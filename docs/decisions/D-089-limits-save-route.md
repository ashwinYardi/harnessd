# D-089 A limits route saves the token budget, and a member's own block saves to the file that holds it

Status: accepted 2026-12-01. Issue: MET-395, part of MET-347. Amends D-026. Follows D-086, D-043, D-040, D-070 and D-077.

Owner decision, 2026-12-01: the owner wants to control a member's behaviour and the team's token budget from the member sheet.

## Change

D-026 says the Team page writes only the `[agents.<name>]` tables. Two writes now go outside that rule:

- **POST /api/limits/token-budget** takes `{ S?, M?, layer?, revision }`. It writes only `[limits] token_budget` of the chosen config.toml, with the same text editor style as the team save. Every comment and every other table stays, `[secrets.*]` included. `layer` is `repo` (default) or `global`, as in D-086. A global save takes the file lock. Each given value is a positive integer, else 400 `invalid_body`. The new file is checked with the config validator before the write. A stale `revision` is 409 `stale_limits`.
- **POST /api/team** writes a member's own instructions to the file that holds them. When the chosen layer's `agents/<name>.md` already holds the instructions, only that file's body is rewritten and its frontmatter stays byte for byte. No `instructions` key goes into config.toml, so the "once per folder" rule of `docs/CONFIG.md` holds. In every other case the config.toml table is written as before.

## Rules

- GET /api/team adds `layers` per agent (global AGENTS.md, repo AGENTS.md, own global, own repo) and a `limits` object (`token_budget`, `cached_token_weight`, `revision`). The joined `instructions` string stays.
- A save writes only the edited layer's text. A repo save never copies the global own block into the repo file.
- The new budget applies wherever `token_budget` applied before: the pre-start budget check (D-040) and the budget meter. After a save the app replaces `config.limits` in the running loop. A run in flight is not stopped.
- The budget stays weighted with `cached_token_weight` (D-043). The route edits S and M of that key only.
- There is no turn cap key (D-070) and no per-agent token budget.
