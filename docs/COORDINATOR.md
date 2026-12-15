# Coordinator: the grill

Before any work starts, the coordinator grills each picked issue itself (SPEC "Autonomy loop" steps 2 and 3, D-011). It uses the grill-with-docs method (D-017), run headless (D-022). Code: `packages/daemon/src/coordinator/`. Types and trigger names: `packages/shared/src/coordinator.ts`.

Agents and the coordinator talk through typed messages: see docs/PROTOCOL.md (D-065, spec only, not yet in the loop).

## Chat threads

Open the Coordinator view to switch between Main and named topic threads. Main stays pinned and receives owner questions and daemon notices. Topic threads appear by last activity. On a phone, open the thread menu in the chat header.

Use **Shift+N** to start a thread, **Shift+S** to switch, **Shift+R** to rename in place, and **Shift+A** to archive or unarchive. **Shift+L** folds the thread list to a slim rail and opens it again; the app keeps the choice. A new thread takes a short title from your first message after its first turn, and you can still rename it. Each row shows the thread's state (Running, Waiting on you or Idle), its last activity time and a one-line summary of the latest reply. On a phone, the list opens as a sheet from the chat header. The **Summary** / **Full** switch in the chat header folds or opens each turn's activity, like **Ctrl+O**. A tool row says what a command does; open the row to see the raw command. The command palette also offers these actions. Reloading keeps the selected thread. Archived threads stay readable in the Archived group. Unarchive a thread to send again. Each thread runs its own turn, so two threads run at once (D-101).

## Contract
`grillIssue(issue, deps)` returns `{ calls, escalation, outcome }`, where `outcome` is `proceed`, `needs_input` or `error`.

`deps` holds everything with a side effect, so tests are pure:

| Dep | What it is |
|---|---|
| `adapter` | A `HarnessAdapter` (D-002). Its id must match the coordinator's harness. |
| `agent` | `resolveAgentConfig(merged, "coordinator")`: model and instructions. |
| `context` | `loadGrillContext(repo, { skillsDir })`: `docs/SPEC.md`, `docs/decisions/*.md`, `GLOSSARY.md`, the workspace vault glossary and the method. |
| `cwd` | The repo. The model may read code and `.harnessd/vault/`; it cannot edit: read-only tools only. |
| `linear` | `comment(issueId, body)` and `moveTo(issueId, state)`. `LinearClient` fits. |
| `notifier` | `Notifier { notify(notice) }`: Slack #harnessd, or `NullNotifier` without a webhook (D-021). |
| `decisions` | `DecisionSink { write(note), term?(note), draft?(note) }`. `createFileDecisionSink(vault)` is the default. |

## Read-only
The coordinator plans and decides. It never edits code, commits or pushes. Every coordinator-role run — grill, plan and any later coordinator step — is a read-only run: it builds its `Task` through `coordinatorTask` in `packages/daemon/src/coordinator/grill.ts`, which sets `readOnly: true`. Builder and QA tasks leave it unset.

| Harness | Flags of a read-only run |
|---|---|
| Claude Code | `--tools Read,Grep,Glob` with `--disallowedTools Edit,Write,NotebookEdit,Bash,mcp__harnessd-memory__write_note`; no `--permission-mode auto` and no `--dangerously-skip-permissions`. |
| Codex | `--sandbox read-only` instead of `danger-full-access` (`-c sandbox_mode="read-only"` on a resume); the D-031 and D-032 isolation and approval flags stay. |
| OpenCode | An inline `OPENCODE_CONFIG_CONTENT` that denies `edit`, `bash`, `webfetch`, `websearch`, `task`, `external_directory` and `question`. `--auto` approves only pending requests and cannot override a deny (checked on 2.3.2). |

The coordinator edits no fix: a failed QA round first goes to a read-only triage run, and only its `code` cases go back to the part's builder as a send-back, resumed when possible (D-046, D-068). A blocking review goes to a coordinator decision, which sends the builder one hint per finding or, under a D-011 trigger, asks the owner (D-062). At `limits.qa_max_failures` QA and the parent go to Needs input and no builder or coordinator run starts (D-014, D-056). An interactive coordinator session cannot get a harness flag from the loop, so `.harnessd/AGENTS.md` carries the same rule. The record is D-059; it amends D-031, D-032 and D-036.

## Review decision (D-062)
A `changes_requested` review is a message to the coordinator. Before the first Linear write, the loop runs one read-only coordinator task (`decideReview` in `packages/daemon/src/coordinator/review-decision.ts`) in the owner's checkout. It has a 10-minute budget and the coordinator turn cap (50). The decision goes to `pendingReviewSettle` in `loop.json`, so a restart replays it with no second run and sends the notice once.

**Prompt.** It holds the part key, title and parent; the part's Goal, Done when, Files, Verify and Out of scope; the Done-when items; every open blocking finding as `R1`…`Rn` with its file, line and kind; the one-pass rule: the builder fixes once and QA checks the fix, with no re-review (D-102); the D-011 trigger list; and the reply contract. It carries no PR diff: the run opens the files it needs in the checkout. It edits nothing.

**Reply contract.** The final message is strict JSON only, with no prose and no code fence. Either:

```json
{ "decision": "fix", "findings": [{ "id": "R1", "hint": "string" }] }
```

with exactly one non-empty hint per open `R<n>`, or:

```json
{
  "decision": "escalate",
  "trigger": "irreversible" | "money" | "secret_or_account" | "public_api_data_model_or_protected_path" | "taste_no_precedent",
  "question": "string",
  "options": ["string"],
  "recommendation": "string"
}
```

An escalate needs one D-011 trigger, a non-empty question, at least one option and a recommendation. A design finding alone is no trigger: the coordinator fixes it, and escalates only when the fix crosses a D-011 line such as the public API, the data model, a protected path, a secret or an account change, money, an irreversible step, or a taste call with no precedent.

**Fix fallback.** An invalid or unusable reply, an unknown finding id, a failed or limited run, or an escalate whose trigger is missing or unknown is a fix send-back with no hints. The loop logs one `review decision failed` or `escalation without a D-011 trigger, sent back as fix` line. Nothing waits on a human by accident.

**No cap.** A part gets one review pass, so the decision runs at most once per part (D-102). `limits.max_review_rounds` is deprecated and ignored. A failed review run counts in `reviewRunFailures` and escalates at `limits.qa_max_failures` (D-014).

## Triage decision (D-068)
A `changes_requested` QA verdict with cases is a message to the coordinator too (MET-287). Before the round is saved, the loop runs one read-only coordinator task per part (`decideTriage` in `packages/daemon/src/coordinator/triage.ts`) in the owner's checkout, with a 10-minute budget and the coordinator turn cap (50). It runs on the next coordinator harness (D-048), with its own switch key `<part id>:coordinator`, and its tokens count toward the parent's budget.

**Prompt.** The part key, title and parent; each failing case with its `repro`, `expected` and `actual`; the CI state and checks at the head QA judged (unknown when the PR moved); each case's commands rerun on a fresh checkout of that head, only when CI passed there, with their result; the six classes; the D-011 trigger list; and the reply contract. It edits nothing and never passes a case.

**Reply contract.** Strict JSON only: one `{ id, class, evidence }` per case id, an optional `permanent` boolean for an outside error, and an `escalation` (`trigger`, `question`, `options`, `recommendation`) for `d011`. An unusable reply or a failed run makes every case `code`, with one `triage failed (<why>), every case is code` line. The rules and actions are in docs/LOOP.md "Triage".

## Method: grill-with-docs
grill-with-docs (D-017) is the `grilling` and `domain-modeling` skills together. Its SKILL.md has `disable-model-invocation: true`, so a headless run cannot start it with the Skill tool. The prompt carries the method instead.

- `loadGrillMethod(skillsDir)` reads `grilling/SKILL.md` and `domain-modeling/SKILL.md` from the installed skill pack (`~/.harnessd/skills/`, MET-21). It drops the frontmatter.
- If either file is missing or empty, the prompt uses `BUILT_IN_GRILL_METHOD`, a short form of the two skills.
- The skills are written for a human who answers each round. Headless rules come first and override them. The coordinator builds the design tree and answers each frontier question itself, with a basis. It stops when the frontier is empty. It asks the human only for a D-011 trigger. It does not edit or write files.

## Glossary
The grill checks each issue against two glossaries. Both are in the prompt.

- `GLOSSARY.md` at the repo root. A human reviews it. The loop never writes it.
- The workspace vault glossary: one note per term in `<repo>/.harnessd/vault/glossary/<slug>.md` (docs/MEMORY.md). The grill writes new terms here.

A term note uses the GLOSSARY-FORMAT style: `**Term**:`, the definition, then `_Avoid_:` words. The first definition of a term wins: a note that exists is never overwritten. To promote a term, copy it into `GLOSSARY.md` in a docs PR.

## Model reply
The prompt carries the method, the coordinator instructions, the issue (title, body, Done when), the spec, every decision record and both glossaries. The model replies with strict JSON only:

```json
{
  "calls": [{ "question": "…", "answer": "…", "basis": "…" }],
  "escalation": null,
  "terms": [{ "term": "…", "definition": "…", "avoid": ["…"] }],
  "precedents": [{ "title": "…", "decision": "…", "why": "…" }],
  "normalizedDoneWhen": ["…"]
}
```

`terms`, `precedents` and `normalizedDoneWhen` are optional; a reply without them is valid. `avoid` is optional. A precedent is a call that is hard to reverse, surprising without context and the result of a real trade-off (the domain-modeling decision-record test). It is also listed in `calls`.

`normalizedDoneWhen` is set only when the ticket's Done-when list cannot pass the plan check. No list may hold more than 18 items (`MAX_NORMALIZED_DONE_WHEN`, a fixed sanity cap since D-071). The list keeps every original requirement and fits the plan rules. The loop saves it on the parent's description with a comment that shows the old and new lists, then plans from it (D-063). An empty array or a blank entry is invalid. This is a reversible ticket clarification, not a D-011 trigger.

`escalation` is `null` or `{ "trigger", "question", "why", "options"? }`. `trigger` is one of the D-011 categories (`ESCALATION_TRIGGERS`): `irreversible`, `money`, `secret_or_account`, `public_api_data_model_or_protected_path`, `taste_no_precedent`. `options` is optional: the choices the question card offers (MET-315). A reply without it stays valid; an empty array or a blank entry is a shape error.

- The final assistant text is parsed. A ```` ```json ```` fence is tolerated. Unknown keys and empty strings are rejected.
- If the reply is invalid or the run fails, the grill retries once with the error. If the retry also fails, the outcome is `error`. Nothing is written: no comment, no note, no state change and no ping.
- An escalation whose trigger is not a D-011 category is not escalated. It is recorded as a call ("not a D-011 trigger, the coordinator decides") and the grill proceeds.

## Side effects
These run in this order. If one fails, the steps after it are skipped and the outcome is `error`.
1. One decision note per call: `<repo>/.harnessd/vault/decisions/<ISSUE>-<slug>.md`, with YAML frontmatter (`issue`, `question`, `decision`, `basis`) and a body. Existing notes are never overwritten.
2. One term note per new term: `<repo>/.harnessd/vault/glossary/<slug>.md`.
3. One draft decision record per precedent: `<repo>/.harnessd/vault/decision-drafts/<ISSUE>-<slug>.md`. It is in the `docs/decisions/` style, numbered `D-NNN`, with `Status: draft <date>.`. To accept it, a docs PR gives it the next number and moves it to `docs/decisions/`. The loop does not open that PR.
4. One Linear comment. It has a header, then one bullet per call (`question → answer (basis: …)`). It then lists new terms and draft decision records, if any. When escalating, it also has the question for the human and the D-011 trigger.
5. On escalation only, the issue moves to **Needs input**.
6. On escalation only, exactly one notice is sent: `<KEY> needs input (<trigger>): <question> <url>`.

Term notes and drafts are never overwritten. A sink without `term` or `draft` skips them; the comment still lists them.

On `proceed`, the issue's state is left alone; the loop goes on to split and assign the issue (docs/LOOP.md).

## Split (D-049, D-071, D-101)
After the grill, the coordinator plans the parts. `MAX_PLAN_PARTS` is 6, a hard upper bound.

**Split rule.** A ticket is one part by default: the ticket already is the planned breakdown. The coordinator splits only for a reason it states, for example work that will not fit one part of size M, or independent chunks. Each extra part adds about 10 to 15 minutes of fixed cost, and parts run one after another. A part is at most size M (D-014).

**Roles and areas.** Each builder role owns file areas through its `areas` globs. For one file, the owner is the builder role whose matching positive area glob is most specific (the longer literal prefix before the first wildcard wins; ties go to role order, then name). A part takes the role that owns most of its files, with ties in role order; a part with any UI-area file takes a role whose areas match that file (D-071). The plan check rejects any other role as `area_role`, and `no_agent` rejects a part whose role has no agent, or a senior part whose role has no senior agent. A `role:<name>` label on the parent overrides the plan at split with one log line; an unknown or non-builder role, or two different role labels, moves the parent to Needs input before any plan run (D-101). A frontend part may also change daemon, shared and CLI files. A frontend part that changes a file under `packages/daemon/` has a Verify command that runs the daemon tests (`daemon_verify`), because its QA browses only the demo app. The QA area, the QA mode and the skill set (impeccable) follow the role. When the coordinator splits by area, the backend part (shared types, API, daemon) comes first and blocks the frontend part, which builds against the merged contract. Docs changes go in the part whose code they describe; a part whose files all lie in a docs builder role's area goes to that role, and `docs_only_part` keeps a multi-part plan from having a docs-only part. Parts that list the same file are chained with `blocks`.

**Brief shape.** Each part has these fields, and the part's Linear description shows them as sections in this order: the marker, **Goal**, **Done when** (the covered parent items, copied as text), **Files**, **Steps**, **Verify** (each command with what its output must show) and **Out of scope**. **Decisions**, **Grill calls**, **Why**, **Spec links** and **Size** follow. The part's own Done when replaces the parent's checklist. There is no free-text **Brief** section.

- Each part has an optional `decisions` array of `{ id, line }`. `id` is `D-NNN` and names a record in `docs/decisions/`; `line` is one sentence on why it applies. The plan prompt asks for it, and forbids "Read docs/SPEC.md and docs/decisions/" in the brief (D-044).
- A missing or empty `decisions` array is valid. A malformed entry makes the plan invalid. A well-formed id with no record file is dropped with one log line.
- Each part also has an optional `calls` array of grill call numbers (1-based) or question texts. The split writes a **Decisions** section (`- D-031: …`) and a **Grill calls** section (question → answer) after the brief in the sub-issue body. The part prompt carries the body, so the builder and QA send-back runs see both.
- The reply always states a `reason`: why the issue stayed one part, or why it split. A plan with no reason is invalid.

**Plan check.** The plan check holds sanity rules only, never a size trigger (D-071). The loop rejects a plan where a part has an empty field, or where one parent Done-when item is in no part. It also rejects a part with a UI file that is not a frontend part, a frontend part before a backend part, and a docs-only part in a multi-part plan. A part has no Done-when or file cap. A rejected plan goes back to the coordinator once with every error. A second bad plan moves the parent to Needs input (MET-160).

**Split note.** The parent's split comment lists each part with its key, role, size, goal and files, and the QA sub-issue with its blockers. It always ends with `Reason: …`, for a split and for a one-part plan.

Parts of a split issue run one after another (docs/LOOP.md "Dispatch"). Each part blocks the next, so only one PR of the parent is open at a time. An L part is refused: the issue goes to Needs input (D-014).

## Questions in the chat (MET-315, D-074, D-073)
A D-011 escalation that carries a question also opens a question card in the Coordinator
chat, so the owner answers without leaving harnessd. Only the three escalations that ask
a question get a card: a grill escalation, a review-decision escalate (D-062) and a triage
d011 (D-068). Stops that ask no question — two QA failures, the token budget,
the babysit cap, the self-update block — stay notices and get no card. A
question raised before this shipped is never backfilled; the Linear path still works for it.

- **Card.** When the escalation's writes are done, the loop appends a `question` item to
  the thread — issue key, trigger, question, the escalation's `options` and
  `recommendation`, the source (`grill`, `review` or `triage`) and the issue ids the
  escalation moved to Needs input — and publishes a durable `coordinator.question` event.
  The grill reply contract gained an optional `options` key (D-022): a reply without it
  stays valid; an empty array or a blank entry is a shape error.
- **Answer route.** `POST /api/coordinator/questions/:id/answer` with
  `{ answer, option?, idempotencyKey }` (docs/API.md) makes the same three writes a
  Linear reply makes today, in this order, through the BoardWriter (D-073):
  1. one comment on the parent, `**Owner answer to** <question>: <answer>`;
  2. the answer appended under `### Owner answers` in the parent's description, before
     any following heading, so the next grill reads it (D-063);
  3. every issue the escalation moved to Needs input, back to Ready.
  Only after all three succeed does the route append an `answer` item with the Linear
  comment url and publish a durable `coordinator.answer` event. The loop code that picks
  the issue up again does not change. The route starts no harness run and no chat turn,
  never answers 409 `busy`, and counts toward no loop accounting. The writes are
  resumable by stage. If a Ready move fails after the comment and description are
  written, the thread saves the answer and the completed moves. The card shows that
  answer and **Retry** after a reload. Retry finishes only the remaining moves with
  the original write keys. A triage d011 publishes the card after both the QA issue
  and its parent have reached Needs input.
- **Linear-side path.** Answering in Linear keeps working: on each tick the loop closes
  every open question whose issue has left Needs input without a chat answer in progress, by appending
  an answer item marked `resolvedOutside`. The card then shows "Resolved outside the chat"
  and no buttons. A question this process is answering holds a claim for the attempt's
  length, so the sweep never closes the card as resolved outside under an in-flight
  answer whose own writes moved the issue.
- **Card UI.** The card shows the issue key, the D-011 trigger and the question; one
  button per option, only when options exist, with the recommended one marked; and always
  a free-text reply. The pending answer shows at once and turns to an error with a Retry
  on a route failure; the durable answer collapses the buttons and the composer and shows
  the answer, the time, and links to the issue and the Linear comment.
- **Live state.** The coordinator's state is served from `GET /api/coordinator/state` and
  the ephemeral `coordinator.state` event, in the winner order: `waiting` (open question
  cards, with the count and the first question's id), `working` (a coordinator-role loop
  run: grilling, planning, deciding a review or triaging `MET-n`), `chatting` (a running
  chat turn, D-074), `polling` (a tick reading Linear with no coordinator run in flight),
  `idle` (which also covers setup and pause). Under `waiting`, the highest other state
  that also holds goes into `also`, shown as a second line. The sidebar shows the state on
  one coordinator line next to the loop's; the Team page shows it on the coordinator's
  teammate card. 'Waiting on you' is a link that opens the Coordinator chat, scrolls to
  the first open question card and focuses it.

## Chat (MET-309, D-074, D-076, D-099)
The owner chats with the coordinator through the local API. Each coordinator thread is its
own long-lived harness session, on the coordinator agent's harness and model, resumed for
each message. The existing conversation is **Main**; the owner can create named topic
threads with their own history and session. Every thread has the harness's full toolset, as
if the owner used the harness directly (D-076): it reads and edits files, runs shell
commands and git, searches the web and starts subagents. It changes the board and the loop
through `harnessd ctl` (docs/CTL.md): it reads the board and its issues, files, edits,
moves, reorders and comments on issues, and pauses or resumes the loop.
The session env prepends a per-repo `harnessd` shim that runs the running daemon's own node
and CLI `bin.js`, so `harnessd ctl` reaches this daemon even when the daemon was launched
through an install wrapper. `HARNESSD_HOME` is passed through and no secret is added. If
the shim cannot be resolved or written, a message answers 503 `ctl_unavailable` and no turn
starts; the inherited PATH is never a fallback.
Code: `packages/daemon/src/coordinator/chat.ts`, `chat-store.ts`, `chat-threads.ts` and
`chat-prompt.ts`.

- **Threads.** Main keeps the existing `thread.jsonl` and `thread.json`, and is named
  `Main`; it cannot be renamed or archived. A named thread stores its own files under
  `threads/<threadId>/`, and `threads.json` lists every thread with its name, times and
  archive time. Names are 1 to 80 characters after trimming and may repeat; a nameless
  create becomes `Thread <n>`. Archive clears the session id and keeps the history readable;
  posting to an archived thread is 409 `archived`, and unarchive starts its next turn cold.
  D-095 notices and D-081 owner-gate cards stay in Main, and the unread badge counts Main.
- **Session.** The cwd is the owner's checkout, the same one grill and plan runs use, and
  it never changes across resumes: Claude Code keys its sessions by cwd. Later messages
  send only the owner's text; the first prompt of a session carries the repo docs index,
  the skill text (grill-with-docs with grilling and domain-modeling, to-tickets and
  to-spec), the ctl usage and the owner permission rule. The first turn of a new or
  unarchived named thread instead adds a brief: open question cards, in-flight and
  Needs-input parents with their reasons, the ten newest decision records, and the notes in
  the Project vault's `preferences/` folder, capped at 6,000 characters. The brief never
  copies another thread's messages or summary. `fallback_harness` applies only
  while a hold is on the main harness (D-035) and only if it passes the permission rule. A
  harness switch starts a new session from a summary (D-046).
- **Harness.** The chat runs on Claude Code, Codex and OpenCode. Each task has its
  harness's full toolset (edits, any shell command and git, web, subagents, skills, MCP)
  and an approval mode, like a builder run (D-076, D-077). Claude Code uses the daemon's
  permission mode. Codex runs on one `codex app-server` per thread with
  `sandbox_mode="danger-full-access"` and `approval_policy="never"`; a later process resumes
  with `thread/resume`. OpenCode runs on one `opencode serve` per thread with the repo's
  allow table, with `git push` denied; a later process opens the stored session id. The D-031,
  D-032 and D-036 isolation stays: a private `CODEX_HOME` for Codex, a fresh
  `OPENCODE_CONFIG_DIR` for OpenCode. Codex and OpenCode no longer answer 409
  `harness_unsupported`; only a harness with no chat mode does. No usable harness is 409
  `no_harness`, with the reasons. Loop coordinator runs stay read-only (D-059).
- **Parallel turns, steer and queue.** Each thread admits its own turn, so two threads run
  turns at the same time and neither refuses the other (D-101). A message sent while a
  thread's turn runs is accepted: Claude Code takes it on stdin and Codex uses `turn/steer`
  (`steered`); OpenCode queues it through the prompt route (`queued`). When the process cannot
  take it, the daemon holds it in the thread and sends it when the turn ends (`queued`). The
  answer carries `delivery`. In the chat (MET-1055), the composer stays on during a turn, and
  a message sent then shows "Steered into the running turn" or "Queued, sends when this turn
  ends"; the queued mark clears when its turn starts. Each thread's unsent draft lives in the
  browser's localStorage, keyed by Project and thread, so a thread switch, a view or tab
  switch and a reload keep it; the 202 clears it and a failed send keeps it. A live subagent
  row ticks its elapsed time and shows "No output for <n> min" from its items and the
  `coordinator.progress` event; a background turn reads "Started by the harness". The base prompt warns each thread that other threads may edit the
  same checkout, so it avoids git writes while another thread runs a turn. The only `busy`
  left is archiving a running thread. In setup the message route is 409 `setup_incomplete`. A
  pause does not block the chat, because the chat must be able to resume the loop.
- **Live sessions (D-101).** Each thread runs one long-lived harness process, started on the
  thread's first turn and kept between turns. A turn ends on the harness's own event (the
  Claude Code `result`, the Codex `turn/completed`, the OpenCode `session.idle`), never on
  process exit, and a foreground subagent keeps its turn open. A background task outlives the
  turn and reports into the thread as a turn with `origin: "background"` where the harness has
  one. The process is reaped after 30 minutes idle with no background task, on archive, on a
  harness switch, on daemon exit, and on a stop of a turn with no open background task; the
  session id is kept, so the next message resumes with `--resume`, `thread/resume` or the
  stored OpenCode session. `POST /api/coordinator/stop` interrupts the selected thread's turn
  and keeps the process and session; if the harness does not take the interrupt, the tree is
  killed and the session id kept (D-048).
- **Stall.** A live session does not stop a quiet turn while a subagent or background call
  is open (D-101). It emits `coordinator.progress` with the call's elapsed and quiet time;
  the watchdog still stops a quiet turn with no open subagent. Loop runs keep D-048.
- **History.** Append-only JSONL in the Project's `coordinator/` folder
  (`<HARNESSD_HOME>/coordinator/<repo id>/` without a Project): Main in `thread.jsonl`
  with a `thread.json` sidecar, each named thread in `threads/<threadId>/`. It survives a
  restart. A torn last line is dropped and a malformed line is
  skipped with one log line. A turn the previous daemon left open settles its running calls
  as `interrupted` and writes a failed turn record before the first new message.
- **Compaction.** A live session uses the harness's own compaction, and its compaction
  event is written as one `compaction` record without dropping the session (D-101). The
  per-turn transport keeps the D-074 rule: after a turn whose last usage event is at or
  over `CONTEXT_BUDGET = 150000` (input plus cache read plus cache write), the chat runs one
  summary turn on the same thread's session, drops the session id, writes a `compaction`
  record, and starts the next message cold with the base prompt plus that thread's summary.
  A failed summary falls back to the last 20 messages.
- **Events.** Reply text streams as an ephemeral `coordinator.delta`. Stored messages, tool
  calls, turn records and compactions are durable `coordinator.*` events on
  `/api/events`, so a reconnect replays them. Every `coordinator.*` event carries the
  thread id when it is not Main. An ephemeral `coordinator.threads` event carries the full
  list after a thread lifecycle change or new activity.
- **Accounting.** The chat never counts for `max_concurrent` or `max_parents`, and its
  tokens go into no parent's budget. Each turn logs one usage line. A self-update waits for
  a running chat turn at the D-033 safe point.

The chat amends D-059; D-059 still holds for every loop run (grill, plan, review decision,
triage). A change the chat causes under a D-011 protected path still goes through the merge
gate (D-013). The question cards and the live state are "Questions in the chat" above.
