# D-093 The Project's own settings reads: scoped status and task-source

Status: accepted 2026-12-03. Issue: MET-410, part of MET-359. Amends the MET-359 grill answer
"Which Settings pages are per-Project and which stay global" and the MET-410 brief's out-of-scope
line ("daemon routes are the backend part"). Follows D-091, D-092 and docs/API.md "Project routes".

## Question

Connections under a selected Project showed only a pointer to config.toml and a line naming the
daemon-wide checks as shared. The reviewer twice ruled that labelling is not "Settings follows the
selected Project": the page must show the Project's task source and its connection checks, or the
brief must account for the missing read contract. The brief cannot be revised by the builder.

## Decision

The daemon serves two read-only, scoped-only routes, and the Connections page consumes them:

- `GET /api/projects/<name>/status` answers `{ "checks": Check[] }`, the full check set run with
  the Project's working repo and name — its config layer, its Linear key chain, and its repo's
  GitHub push, CI and git checks. One run at a time per Project, like the unscoped status.
- `GET /api/projects/<name>/task-source` answers `{ "source", "configured": TaskSourceId | null }`
  for the Project's config, read-only: the add flow or the Project's config.toml sets it.

They are scoped only, and never in the Project-route templates: the unscoped `/api/status` and
`/api/task-source` keep answering for the daemon, so the old-route rule cannot turn them into a
409 and the shell's daemon-wide reads are untouched.

Under a Project, Settings → Connections reads these two routes, shows the Project's task source
read-only (the radios are disabled; the card says the Project's config.toml sets it), feeds the
connection cards the Project's checks, shows the Project's Linear checks under its key card, and
keeps the daemon's Slack webhook field. One plain line names what stays shared: "The GitHub
sign-in, the Slack webhook, the port and the skill pack are the daemon's, shared by all Projects."
The page header no longer carries the global "Shared by all Projects" line, because the page now
shows Project data; the page's own line carries the split. The legacy loop's page is unchanged.

## Why the frontend part carries a daemon route

The read contract was missing from every part of the split: the grill answer named the task source
per-Project but cited only the `/team` and `/limits` routes, and no backend part owned a per-Project
status read. The reviewer's remedy "provide selected-Project data" cannot be met without the reads.
Both routes are additive, read-only, and built on the status engine's existing `project` and
`repoDir` options (the same binding the Project secret routes use after a key save).
