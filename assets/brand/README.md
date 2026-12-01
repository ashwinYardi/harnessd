# harnessd brand

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="lockup-dark.svg">
  <img src="lockup.svg" alt="harnessd" height="48">
</picture>

The Work lamp is direction A from the [direction sheet](directions/README.md).
Its round head represents the coordinator. The base connects the two feet,
which represent the harnesses. The lowercase wordmark uses the Bricolage
Grotesque SemiBold outlines from direction C (SIL Open Font License 1.1).
[D-080](../../docs/decisions/D-080-brand-mark.md) records the owner’s pick.

| Asset | Use |
|---|---|
| `mark.svg`, `mark-dark.svg` | One-colour Work lamp |
| `wordmark.svg`, `wordmark-dark.svg` | Outlined Bricolage Grotesque lettering |
| `lockup.svg`, `lockup-dark.svg` | Work lamp and wordmark, used in the root README |
| `favicon.svg`, `favicon-16.png`, `favicon-32.png` | Tungsten tile for browser tabs |
| `app-icon.svg`, `favicon-512.png`, `apple-touch-icon.png` | Tungsten tile for app and touch icons |
| `social-preview.png` | One-colour lockup on the Studio light ground |

Use the ink assets on light backgrounds and the tungsten assets on dark
backgrounds. The app and favicon use the same tungsten tile and dark lamp ink
in both themes. The palette comes from the
[Studio lamp tokens](../../docs/design/studio/tokens.md).

Keep the original proportions and clear space around the mark and lockup.
Use the SVGs whenever possible. The wordmark is outlined so the artwork
renders without an installed font.

## Regenerate

From the repo root, install the workspace dependencies and run:

```sh
python3 assets/brand/src/build.py
node assets/brand/src/render.mjs
```

The Python script reads the approved SVG outlines and also syncs the app
favicon. The PNG renderer uses Playwright with Chromium. Pass
`--chrome <executable>` to use a locally installed Chrome.

The original direction sheet can be regenerated separately with
`python3 assets/brand/src/build.py directions` and
`node assets/brand/src/render.mjs directions`. The Python sheet target needs
fonttools, brotli, uharfbuzz and skia-pathops. The font and its license are in
[Studio’s fonts directory](../../docs/design/studio/fonts/).
