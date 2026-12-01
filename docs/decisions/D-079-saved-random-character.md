# D-079. A teammate's character is a saved random pick from a curated mixed set

Status: Draft

Amends item 3 of D-075. The daemon assigns each teammate an Open Peeps preset from a catalogue of six women and six men. It favours the less represented look, picks an unused preset until all twelve are in use, and reuses a least-used preset once the catalogue is exhausted.

The daemon saves the pick as `character` in `[agents.<name>]`, in the workspace config when its `.harnessd/` folder exists and in the global config otherwise. It fills missing picks during startup, including setup, and assigns a pick in the same write as a team addition. A rename gives a new character. The field layers like `model`. Clients fall back to the agent name seed if the ID is missing or unknown.

The Team card uses a separate expression for each state. Failed runs show the blank expression with a solid amber lamp. The latest failure is kept in memory until the agent starts another run or the daemon restarts. A usage limit follows D-034 and shows the limited expression. Paused uses the eyes-closed expression.
