# Coordinator thread research

This compares publicly documented session behavior as of 2026-12-08. The design
question is what a new coordinator topic needs to know about the Project, and
which context should stay with the topic that produced it.

## Claude Code

- **Session and organization.** Local sessions have ids and a saved JSONL
  transcript tied to a working directory. Users can name them with `/rename`
  and switch via the `/resume` picker or a session id. Hosted sessions have a
  sidebar archive and a way to restore them. Equivalent local CLI archive
  behavior (unverified). [How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works)
  [Claude Code cloud sessions](https://code.claude.com/docs/en/claude-code-on-the-web)
- **Long context and handoff.** Claude can compact a session automatically or
  on request, summarizing early context. A resume continues the same id. A fork
  starts a new id with copied history. A fresh session starts with project
  instructions and can use auto-memory files such as `MEMORY.md` to carry
  durable learnings across topics. [Sessions and context](https://code.claude.com/docs/en/how-claude-code-works)
  [Claude Code memory](https://code.claude.com/docs/en/memory)

## Codex

- **Session and organization.** Codex stores turns in threads with ids. The
  app lets users move between threads, rename them, archive them and browse
  the archive. The app-server exposes resume, archive and unarchive.
  [Codex App Server](https://learn.chatgpt.com/docs/app-server)
  [Codex Remote workflow](https://developers.openai.com/blog/mastering-codex-remote-for-engineering)
- **Long context and handoff.** Codex supports compaction to continue long
  conversations. A fork creates a thread with copied history and can stop the
  copy at a particular turn. An independent thread can load shared repository
  instructions from `AGENTS.md`. When enabled, local Codex memories can also
  generate files from eligible earlier chats and provide recall in new chats.
  [Codex App Server](https://learn.chatgpt.com/docs/app-server)
  [Codex prompting guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide)
  [Codex memories](https://learn.chatgpt.com/docs/customization/memories?surface=app)

## T3 Code

- **Session and organization.** A project holds app threads with their own
  titles and provider sessions. Users switch in the sidebar or open a thread
  link. Titles can be changed, and archived threads can be restored. App
  history and provider context have separate lifecycles.
  [Working with threads](https://t3.codes/docs/thread-sidebar)
  [T3 Code releases](https://github.com/pingdotgg/t3code/releases)
  [Thread lineage and context transfer](https://github.com/pingdotgg/t3code/blob/main/docs/orchestration-v2/thread-lineage-and-context-transfer.md)
- **Long context and handoff.** The composer exposes compaction on providers
  that support it, and T3 has Claude idle compaction. A portable fork or
  provider switch sends a bounded selection of history when a native
  continuation is unavailable. A new thread can also reference an older one
  for the agent to read on demand. A T3-wide persistent memory file that
  automatically seeds new threads across providers (unverified).
  [Messages and context](https://t3.codes/docs/composer)
  [Portable handoffs](https://t3.codes/docs/portable-handoffs)

## Capy

- **Session and organization.** A thread is a durable conversation with an
  execution environment. Users can reopen a thread from the sidebar, search
  by title or content, and use the app or API to rename, archive or unarchive
  it. [Capy API reference](https://docs.capy.ai/api-reference/overview)
  [Capy FAQ](https://docs.capy.ai/faq)
- **Long context and handoff.** Capy documents compaction thresholds per thread
  and offers both a fork and a summary-based fork in the app. The exact
  selection and retention rules for the summary (unverified). A fresh thread
  can mention an older one for the agent to read. Shared instructions can
  live in Drive or in repository `AGENTS.md` files.
  [Capy changelog](https://capy.ai/changelog)
  [Capy FAQ](https://docs.capy.ai/faq)
  [Capy instructions](https://docs.capy.ai/instructions)

## OpenHands

- **Session and organization.** Agent Canvas opens saved conversations from
  its history and supports renaming, suspending or resuming work, archiving
  and restoring archived conversations. Remote conversations have stored
  titles. The standalone SDK's local conversation does not use titles.
  [Agent Canvas conversations](https://github.com/OpenHands/docs/blob/main/openhands/usage/agent-canvas/conversations.mdx)
  [SDK conversation forks](https://raw.githubusercontent.com/OpenHands/docs/main/sdk/guides/convo-fork.mdx)
- **Long context and handoff.** The condenser builds a shorter model view from
  a saved event log. Its summarizing implementation replaces selected context
  with a model-generated summary in that view. A fork copies events,
  configuration and workspace metadata into a new conversation id. A fresh
  conversation can opt into disk-backed user and project `MEMORY.md` indexes
  for facts that should persist across conversations.
  [Condenser architecture](https://github.com/OpenHands/docs/blob/main/sdk/arch/condenser.mdx)
  [SDK conversation forks](https://raw.githubusercontent.com/OpenHands/docs/main/sdk/guides/convo-fork.mdx)
  [Persistent memory](https://github.com/OpenHands/docs/blob/main/sdk/guides/persistent-memory.mdx)

## Recommendation

Use named topic threads with their own session, transcript and compaction.
Keep Main as the permanent inbox for notices and owner questions. Start a
new or reopened topic with a capped brief assembled from current questions,
the board, recent decisions and explicit owner preferences. A topic starts
from these Project sources so stale conversational context does not follow
it. Keep one active turn per Project because all topics can edit the owner's
checkout. [D-096](../decisions/D-096-coordinator-threads.md)
