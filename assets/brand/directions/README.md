# Logo directions

Three directions for the harnessd mark. The owner picks one. This folder changes no app, favicon or README file.

| Light | Dark |
|---|---|
| ![The direction sheet on the light ground](sheet-light.png) | ![The direction sheet on the dark ground](sheet-dark.png) |

The sheet shows each direction at 128, 32 and 16 px, on its brand tile and in one colour. It renders at 1x, so the small sizes show their real pixels. Open `sheet.html` to see it live; it follows the system theme.

## The directions

**(A) Work lamp.** `a-work-lamp.svg`. The prototype's lamp-on-stand glyph, redrawn on the 48-unit grid. A round lamp head (the coordinator) sits on a stand, and its base bar spans two short feet (the harnesses). Lamp-ink on a rounded tungsten tile in the app and the favicon, one colour elsewhere.

**(B) Lit H.** `b-lit-h.svg`. The D-027 H with rounded terminals and tighter proportions. The junction ring is filled with tungsten, so the coordinator reads as the one lit point. Two colours on a rail-blue tile.

**(C) Cue monogram.** `c-cue-monogram.svg`. A lowercase 'h' in Bricolage Grotesque on the tungsten tile, with the bowl's counter cut as a round lamp. It pairs with a new Bricolage wordmark.

Every option retires the Junction teal accent for the D-075 lamp colours.

Each SVG holds the brand tile, then the one-colour mark in `currentColor`. The C file also holds the lockup with the wordmark.

## Colours
All colours come from `docs/design/studio/tokens.md`. `build.py` converts each oklch token to hex.

| Name | Token | Hex | Use |
|---|---|---|---|
| Tungsten | `--lamp` (dark) | `#F8DEA8` | The A and C tile. The lit lamp in B. |
| Lamp-ink | `--lamp-ink` (dark) | `#0E1624` | The A and C glyph. |
| Rail-blue | `--rail` (dark) | `#08162A` | The B tile. |
| Paper | `--fg` (dark) | `#F2F0EC` | The B glyph. |
| Ground, light | `--ground` (light) | `#F3F6FA` | The light sheet. |
| Ground, dark | `--ground` (dark) | `#110E0B` | The dark sheet. |

Contrast, from `build.py`: lamp-ink on tungsten 13.8:1, paper on rail-blue 15.9:1, tungsten on rail-blue 13.8:1.

Two tiles almost vanish on their own ground. The tungsten tile on the light ground is 1.2:1, and the rail-blue tile on the dark ground is 1.1:1. The glyph inside still carries the mark, but the tile edge does not.

## Not a known product mark
This is a visual check against marks we know. It is not a trademark search.

- **A.** No known product uses a disc on a stand over a footed bar. Its nearest shapes are generic icons: a joystick, a desk lamp and a stool. The two feet and the base bar keep it from the plain joystick icon.
- **B.** Other H marks (Honda, Hilton, Hyundai) use a slanted or flared H, or an H in an oval. None has a ring at the crossbar. Risk: the one-colour B, two tall bars with a ring between them, recalls the TIE fighter silhouette from Star Wars. The continuous crossbar and the lit lamp set it apart. A shorter H or a smaller ring would cut the likeness further.
- **C.** Risk: Heroku's mark is also a lowercase 'h' on a rounded tile. C differs in its colour (tungsten, not purple), its upright Bricolage letter, and the round lamp cut in the counter. Heroku's 'h' has no counter cut.

## Font
Direction C and its wordmark use Bricolage Grotesque (Bold for the 'h', SemiBold for the wordmark) by The Bricolage Grotesque Project Authors, under the [SIL Open Font License 1.1](https://openfontlicense.org). The letters are converted to SVG paths, so no file here ships the font. The source font is `docs/design/studio/fonts/bricolage-grotesque.woff2`, and its license is beside it. `packages/ui/THIRD_PARTY_NOTICES.md` also credits it.

## Rebuild
From the repo root:
```sh
pip install fonttools brotli uharfbuzz skia-pathops
python3 assets/brand/src/build.py directions
node assets/brand/src/render.mjs directions    # needs Playwright Chromium
```
The `directions` target writes only to this folder.
