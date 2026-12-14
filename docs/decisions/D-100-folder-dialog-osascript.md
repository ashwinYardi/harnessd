# D-100 The folder dialog runs osascript, and drives no other app

Status: accepted (MET-1032, MET-1038). Scopes [D-031](D-031-signin-child-process.md).

## Decision

D-031's "No `osascript`" rule covers sign-in only. It banned AppleScript that
drives Terminal, because that raises a macOS Automation prompt.

Add Project's **Choose folder** opens the OS folder dialog through the daemon.
The daemon spawns `/usr/bin/osascript` with one fixed argv:

```
-e 'POSIX path of (choose folder with prompt "Choose a repo folder")'
```

- `choose folder` is a Standard Additions command. osascript runs it itself, so
  it controls no other app and raises no Automation prompt.
- The argv is fixed. No shell runs, stdin is closed, and the request body is
  `{}`, so no request text reaches the command line (D-026).
- The code must never add `tell application "System Events"`, or any other app
  target. A test checks the argv for it.
- Only macOS with `/usr/bin/osascript` is supported (D-007). Other platforms
  answer `supported: false`, and the UI keeps the text field.
- The routes are loopback-only like every route (D-024). One dialog runs at a
  time, and a 10-minute limit stops it with its process tree (D-048).

## Why

A browser page never gets an absolute path, and the repo has no desktop shell
yet. The daemon already runs on the owner's Mac, so it can open the dialog.

## Consequences

- Any later osascript use needs its own decision record. This one covers only
  the folder dialog's fixed argv.
- A Linux or Windows dialog (zenity, a portal, a shell dialog) is future work.
