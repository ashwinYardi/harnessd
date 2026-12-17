# D-111 A Harnesses card shows its maker's logo in colour on a logo tile
Status: accepted 2026-12-17. Amends D-029 (one-colour logos) and D-075 point 7. Issue: MET-1093.

- **Where colour applies.** Only the logo tile on a Settings → Harnesses card shows a maker's logo in colour. Inline logos next to text stay one-colour (D-029).
- **The logo tile.** The tile is the neutral `--raised` fill. It has a 1 px `--line` border and rounded-lg corners. The mark uses its Simple Icons hex when that hex has at least 3:1 contrast on the tile in the theme. Otherwise the mark uses `--fg`.
- **No mark, no badge.** Grok Build has no Simple Icons maker logo. Its tile shows a lucide terminal glyph. Draw no brand mark by hand. Use no two-letter badge.
- **State never depends on colour.** A card's state shows as a shape and a word. Colour alone never names Ready, Not found, Not signed in, limited or blocked.
- **Source and licence.** The paths and hex values come from Simple Icons (CC0-1.0), except the Git logo (CC BY 3.0). Slack and OpenAI are copied from Simple Icons 15.22.0. See `packages/ui/THIRD_PARTY_NOTICES.md`.

Why: the owner asked for colour in MET-1093. A neutral tile keeps the brand mark quiet and keeps state colours for state.
