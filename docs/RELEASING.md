# Releasing

Linear milestones and GitHub releases map one to one, and both are named by the release tag. GitHub has no milestones: Linear is the one place that groups issues into a release.

| Tag | Linear milestone (project harnessd) | State |
|---|---|---|
| v0.1.0-alpha.1 | Foundation | Released |
| v0.1.0-alpha.2 | One agent ships a task | Released |
| v0.1.0-alpha.3 | Autopilot loop | Released |
| v0.1.0-beta.1 | Visible and installable | Shipped inside v0.1.0 |
| v0.1.0 | Self-hosting | Released |
| v0.1.1 | Talk to the team | Released |
| v0.1.2 | Clear the queue | Open |
| v0.1.3 | Hands-off team | Open |
| v0.2.0 | Cloud, sandboxes and canvas | Open |

## Rules
1. Every Linear parent issue belongs to exactly one milestone. A new issue goes in the earliest milestone that needs it. If it fits none, it goes in the next one.
2. Every PR has `MET-n` in the title. A PR gets no GitHub milestone.
3. A release ships when every issue in the milestone is Done and CI on main is green:
   - Tag `main` with the milestone tag (SemVer; `-alpha.N` and `-beta.N` are GitHub pre-releases).
   - Create a GitHub release from the tag. Notes: the milestone's goal in one line, then one line per issue (`MET-n title (#PR)`), then known gaps.
   - Add the release link and date to the Linear milestone description.
4. Moving an issue between milestones is a decision. Note it on the Linear milestone with the reason.
5. The coordinator cuts releases. Tags are never moved or deleted.
