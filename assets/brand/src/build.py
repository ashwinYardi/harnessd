"""Generate the harnessd brand SVGs.

Usage, from the repo root:
    pip install fonttools uharfbuzz
    python3 assets/brand/src/build.py --font-dir <folder with the Inter .otf files>
    node assets/brand/src/render.mjs     # PNGs, needs Playwright with Chromium

The directions target writes the logo direction sheet to assets/brand/directions/ only.
It rewrites no other brand file:
    pip install fonttools brotli uharfbuzz skia-pathops
    python3 assets/brand/src/build.py directions
    node assets/brand/src/render.mjs directions

Every letter is converted to an SVG path, so no file depends on an installed font.
Font: Inter 4.0 (Inter Display SemiBold and Inter Display Medium), SIL Open Font License 1.1.
"""

import argparse
import json
import os
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

OUT = Path(__file__).resolve().parent.parent

# Colors. See assets/brand/README.md for the contrast table.
INK = "#16171A"
PAPER = "#F7F6F2"
ACCENT = "#0B7666"  # on light backgrounds
ACCENT_DARK = "#3CC6B0"  # on dark backgrounds
MUTED = "#5A5D63"  # tagline on PAPER

# The H mark on a 48-unit grid (a 64-unit grid with its 8-unit margin removed).
# Two upright bars are the harnesses. One continuous crossbar is the coordinator.
# The hole cut through the centre of the crossbar leaves a ring: the one point where
# every harness meets.
MARK_SIZE = 48
MARK = (10, 14, 5, "round")  # bar width, crossbar height, hole radius, hole shape
# The 16 and 32 px tiles use heavier strokes, so that at 12 and 24 px every edge
# sits on a whole pixel. The hole is a 2 px square there: a 2 px circle turns grey.
MARK_SMALL = (12, 16, 4, "square")


def fmt(v):
    v = round(v, 2)
    return str(int(v)) if v == int(v) else str(v)


def mark_d(x=0.0, y=0.0, scale=1.0, geometry=MARK):
    """One even-odd path for the mark, at offset (x, y) and the given scale."""
    bar_w, cross_h, hole_r, hole_shape = geometry

    c = MARK_SIZE / 2
    cx, cy, r = x + c * scale, y + c * scale, hole_r * scale
    if hole_shape == "square":
        hole = f"M{fmt(cx - r)} {fmt(cy - r)}h{fmt(2 * r)}v{fmt(2 * r)}h{fmt(-2 * r)}z"
    else:
        hole = f"M{fmt(cx - r)} {fmt(cy)}a{fmt(r)} {fmt(r)} 0 1 0 {fmt(2 * r)} 0a{fmt(r)} {fmt(r)} 0 1 0 {fmt(-2 * r)} 0z"
    # One outline for the bars and the crossbar, so the hole is the only even-odd cut.
    w, b, h = MARK_SIZE, bar_w, cross_h
    top, bot = c - h / 2, c + h / 2
    pts = [(0, 0), (b, 0), (b, top), (w - b, top), (w - b, 0), (w, 0), (w, w), (w - b, w),
           (w - b, bot), (b, bot), (b, w), (0, w)]
    outline = "M" + "L".join(f"{fmt(x + px * scale)} {fmt(y + py * scale)}" for px, py in pts) + "z"
    return outline + hole


def mark_paths(fill, x=0.0, y=0.0, scale=1.0, geometry=MARK):
    return f'<path fill="{fill}" fill-rule="evenodd" d="{mark_d(x, y, scale, geometry)}"/>'


class Text:
    """Shapes a string with HarfBuzz (kerning on) and returns one path per glyph."""

    def __init__(self, fontfile, text, track=0, adjust=None):
        blob = hb.Blob.from_file_path(fontfile)
        font = hb.Font(hb.Face(blob))
        buf = hb.Buffer()
        buf.add_str(text)
        buf.guess_segment_properties()
        hb.shape(font, buf, {"kern": True, "liga": False, "calt": False})
        tt = TTFont(fontfile)
        gs = tt.getGlyphSet()
        order = tt.getGlyphOrder()
        self.upm = tt["head"].unitsPerEm
        self.glyphs = []
        x = 0
        xmin, ymin, xmax, ymax = 1e9, 1e9, -1e9, -1e9
        adjust = adjust or {}
        for i, (info, pos) in enumerate(zip(buf.glyph_infos, buf.glyph_positions)):
            x += adjust.get(i, 0)
            name = order[info.codepoint]
            pen = SVGPathPen(gs, ntos=lambda v: fmt(v))
            gs[name].draw(TransformPen(pen, (1, 0, 0, -1, x + pos.x_offset, 0)))
            bp = BoundsPen(gs)
            gs[name].draw(TransformPen(bp, (1, 0, 0, -1, x + pos.x_offset, 0)))
            if bp.bounds:
                b = bp.bounds
                xmin, ymin = min(xmin, b[0]), min(ymin, b[1])
                xmax, ymax = max(xmax, b[2]), max(ymax, b[3])
            self.glyphs.append(pen.getCommands())
            x += pos.x_advance + track
        self.bounds = (xmin, ymin, xmax, ymax)


def svg(w, h, body, title):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {fmt(w)} {fmt(h)}" '
        f'width="{fmt(w)}" height="{fmt(h)}" role="img" aria-label="{title}">'
        f"<title>{title}</title>{body}</svg>\n"
    )


def glyph_group(text, fill, accent, dx, dy, s):
    out = []
    last = len(text.glyphs) - 1
    for i, d in enumerate(text.glyphs):
        color = accent if i == last else fill
        out.append(f'<path fill="{color}" d="{d}"/>')
    return f'<g transform="translate({fmt(dx)} {fmt(dy)}) scale({s})">{"".join(out)}</g>'


def contrast(a, b):
    def lum(h):
        c = [int(h[i : i + 2], 16) / 255 for i in (1, 3, 5)]
        c = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c]
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

    la, lb = sorted((lum(a), lum(b)), reverse=True)
    return round((la + 0.05) / (lb + 0.05), 2)


def tile(size, radius, mark_w, geometry=MARK):
    """The mark in Paper, centred on an Ink tile."""
    offset = (size - mark_w) / 2
    corner = f' rx="{radius}"' if radius else ""
    return f'<rect width="{size}" height="{size}"{corner} fill="{INK}"/>' + mark_paths(
        PAPER, offset, offset, mark_w / MARK_SIZE, geometry
    )

# ---------- Logo directions (MET-366) ----------
# The directions target writes only to assets/brand/directions/. It rewrites no other
# brand file. Every colour comes from docs/design/studio/tokens.md (D-075), and every
# glyph sits on the 48-unit grid (D-027). Needs fonttools, brotli, uharfbuzz and
# skia-pathops.

STUDIO_FONTS = OUT.parent.parent / "docs" / "design" / "studio" / "fonts"


def oklch_hex(lightness, chroma, hue):
    """An oklch() token as an sRGB hex, so the SVGs render in every viewer."""
    import math

    a, b = chroma * math.cos(math.radians(hue)), chroma * math.sin(math.radians(hue))
    l_ = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m_ = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s_ = (lightness - 0.0894841775 * a - 1.2914855480 * b) ** 3
    rgb = (
        4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
        -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
        -0.0041960863 * l_ - 0.7034186147 * m_ + 1.7076147010 * s_,
    )

    def enc(v):
        v = min(max(v, 0.0), 1.0)
        v = 12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055
        return round(v * 255)

    return "#" + "".join(f"{enc(v):02X}" for v in rgb)


# tokens.md names in brackets. Tungsten and lamp-ink are the dark-theme --lamp pair.
TUNGSTEN = oklch_hex(0.91, 0.075, 85)  # --lamp (dark)
LAMP_INK = oklch_hex(0.2, 0.03, 262)  # --lamp-ink (dark)
RAIL_BLUE = oklch_hex(0.2, 0.045, 258)  # --rail (dark)
RAIL_PAPER = oklch_hex(0.955, 0.006, 85)  # --fg (dark): the H on the rail-blue tile
SHEET = {
    "light": {
        "ground": oklch_hex(0.972, 0.006, 262),  # --ground
        "fg": oklch_hex(0.22, 0.03, 262),  # --fg
        "fg2": oklch_hex(0.42, 0.03, 262),  # --fg-2
        "line": oklch_hex(0.89, 0.012, 262),  # --line
    },
    "dark": {
        "ground": oklch_hex(0.165, 0.008, 70),
        "fg": oklch_hex(0.955, 0.006, 85),
        "fg2": oklch_hex(0.79, 0.012, 80),
        "line": oklch_hex(0.3, 0.01, 70),
    },
}
TILE_RADIUS = 11  # on the 48-unit tile, about 22 percent, as the app icon
KAPPA = 0.5522847498  # a quarter circle as one cubic


def _circle(pen, cx, cy, r):
    k = r * KAPPA
    pen.moveTo((cx + r, cy))
    pen.curveTo((cx + r, cy + k), (cx + k, cy + r), (cx, cy + r))
    pen.curveTo((cx - k, cy + r), (cx - r, cy + k), (cx - r, cy))
    pen.curveTo((cx - r, cy - k), (cx - k, cy - r), (cx, cy - r))
    pen.curveTo((cx + k, cy - r), (cx + r, cy - k), (cx + r, cy))
    pen.closePath()


def _rrect(pen, x, y, w, h, r=0.0):
    k = r * (1 - KAPPA)
    pen.moveTo((x + r, y))
    pen.lineTo((x + w - r, y))
    if r:
        pen.curveTo((x + w - k, y), (x + w, y + k), (x + w, y + r))
    pen.lineTo((x + w, y + h - r))
    if r:
        pen.curveTo((x + w, y + h - k), (x + w - k, y + h), (x + w - r, y + h))
    pen.lineTo((x + r, y + h))
    if r:
        pen.curveTo((x + k, y + h), (x, y + h - k), (x, y + h - r))
    pen.lineTo((x, y + r))
    if r:
        pen.curveTo((x, y + k), (x + k, y), (x + r, y))
    pen.closePath()


def _shape(*parts):
    """The union of simple parts: each part is (draw function, args)."""
    import pathops

    path = pathops.Path()
    for draw, *args in parts:
        draw(path.getPen(), *args)
    path.simplify(fix_winding=True)
    return path


def _minus(a, b):
    import pathops

    return pathops.op(a, b, pathops.PathOp.DIFFERENCE, fix_winding=True)


def _d(path):
    pen = SVGPathPen(None, ntos=fmt)
    path.draw(pen)
    return pen.getCommands()


def direction_a():
    """Work lamp: the Studio prototype's lamp-on-stand glyph on the 48-unit grid.
    A round lamp head (the coordinator) on a stand; the base bar spans two short feet
    (the harnesses)."""
    body = _shape(
        (_circle, 24, 13, 12),  # the lamp head
        (_rrect, 21, 23, 6, 14),  # the stand
        (_rrect, 5, 35, 38, 6, 3),  # the base bar
        (_rrect, 8, 39, 7, 8, 1.5),  # the two feet
        (_rrect, 33, 39, 7, 8, 1.5),
    )
    return {"body": _d(body), "lamp": None}


def direction_b():
    """Lit H: the D-027 H with rounded terminals and tighter proportions. Two upright
    bars (the harnesses), one crossbar (the coordinator) with a ring at its centre. The
    lit lamp inside the ring is the coordinator."""
    body = _shape(
        (_rrect, 4, 0, 9, 48, 4.5),  # left bar
        (_rrect, 35, 0, 9, 48, 4.5),  # right bar
        (_rrect, 13, 19, 22, 10),  # the crossbar
        (_circle, 24, 24, 11),  # the ring around the junction
    )
    hole = _shape((_circle, 24, 24, 7))
    lamp = _shape((_circle, 24, 24, 4.5))
    return {"body": _d(_minus(body, hole)), "lamp": _d(lamp)}


def _bricolage(weight):
    """A static Bricolage Grotesque instance, saved as a TTF for HarfBuzz."""
    import tempfile

    from fontTools.varLib import instancer

    font = TTFont(STUDIO_FONTS / "bricolage-grotesque.woff2")
    static = instancer.instantiateVariableFont(font, {"wght": weight, "wdth": 100, "opsz": 96})
    static.flavor = None
    out = Path(tempfile.mkdtemp()) / f"bricolage-{weight}.ttf"
    static.save(out)
    return out


def direction_c(font_file):
    """Cue monogram: a lowercase 'h' in Bricolage Grotesque Bold. The counter under the
    arch is filled and cut again as one round lamp."""
    import pathops

    tt = TTFont(font_file)
    gs = tt.getGlyphSet()
    glyph = gs[tt.getBestCmap()[ord("h")]]
    bp = BoundsPen(gs)
    glyph.draw(bp)
    xmin, ymin, xmax, ymax = bp.bounds
    # Font units, at wght 700: the counter runs from the stem (x 183) to the leg (x 375),
    # and the arch's inner top is at y 411.5. Stop if the font changes under us.
    assert (round(xmin), round(ymin), round(xmax), round(ymax)) == (38, 0, 519, 695), bp.bounds
    cx, cy, rim = 279, 315, 24
    lamp_r = 96 - rim  # the counter is 192 wide

    h = pathops.Path()
    glyph.draw(h.getPen())
    web = _shape(
        (_rrect, 183, cy - 96, 192, 96),  # the counter, closed below the lamp
        (_circle, cx, cy, 110),  # ...and up into the arch
    )
    web = pathops.op(web, _shape((_rrect, 0, cy - 96, 1000, 1000)), pathops.PathOp.INTERSECTION)
    filled = pathops.op(h, web, pathops.PathOp.UNION, fix_winding=True)
    mono = _minus(filled, _shape((_circle, cx, cy, lamp_r)))

    # Fit the glyph to the 48-unit grid: full height, centred, y down.
    s = MARK_SIZE / (ymax - ymin)
    dx = (MARK_SIZE - (xmax - xmin) * s) / 2 - xmin * s
    pen = SVGPathPen(None, ntos=fmt)
    mono.draw(TransformPen(pen, (s, 0, 0, -s, dx, ymax * s)))
    return {"body": pen.getCommands(), "lamp": None}


# How large each glyph sits on its tile, in units of the 48-unit tile.
TILE_FIT = {"a": 30, "b": 28, "c": 32}


def tile_svg(key, glyph, tile_fill, body_fill, lamp_fill):
    size = TILE_FIT[key]
    o, sc = (MARK_SIZE - size) / 2, round(size / MARK_SIZE, 6)
    lamp = f'<path fill="{lamp_fill}" d="{glyph["lamp"]}"/>' if glyph["lamp"] else ""
    return (
        f'<rect width="48" height="48" rx="{TILE_RADIUS}" fill="{tile_fill}"/>'
        f'<g transform="translate({fmt(o)} {fmt(o)}) scale({sc})">'
        f'<path fill="{body_fill}" d="{glyph["body"]}"/>{lamp}</g>'
    )


def mono_svg(glyph):
    lamp = f'<path d="{glyph["lamp"]}"/>' if glyph["lamp"] else ""
    return f'<g fill="currentColor"><path d="{glyph["body"]}"/>{lamp}</g>'


def build_directions(out):
    bold = _bricolage(700)
    glyphs = {"a": direction_a(), "b": direction_b(), "c": direction_c(bold)}
    tiles = {
        "a": tile_svg("a", glyphs["a"], TUNGSTEN, LAMP_INK, None),
        "b": tile_svg("b", glyphs["b"], RAIL_BLUE, RAIL_PAPER, TUNGSTEN),
        "c": tile_svg("c", glyphs["c"], TUNGSTEN, LAMP_INK, None),
    }
    monos = {k: mono_svg(g) for k, g in glyphs.items()}

    # The C wordmark: "harnessd" in Bricolage Grotesque SemiBold, as paths.
    word = Text(str(_bricolage(600)), "harnessd", track=-12)
    wxmin, wymin, wxmax, wymax = word.bounds
    wm_h = 26.0  # ascender to baseline, in 48-unit grid units
    wm_s = wm_h / (wymax - wymin)
    wm_w = (wxmax - wxmin) * wm_s
    wm_paths = "".join(f'<path d="{d}"/>' for d in word.glyphs)

    def wordmark(x, y):
        return (
            f'<g fill="currentColor" transform="translate({fmt(x - wxmin * wm_s)} '
            f'{fmt(y - wymin * wm_s)}) scale({round(wm_s, 6)})">{wm_paths}</g>'
        )

    gap = 14
    lockup_w = MARK_SIZE + gap + wm_w
    lockup_tile = tiles["c"] + wordmark(MARK_SIZE + gap, (MARK_SIZE - wm_h) / 2)
    lockup_mono = monos["c"] + wordmark(MARK_SIZE + gap, (MARK_SIZE - wm_h) / 2)

    names = {"a": "Work lamp", "b": "Lit H", "c": "Cue monogram"}
    files = {"a": "a-work-lamp.svg", "b": "b-lit-h.svg", "c": "c-cue-monogram.svg"}

    # Each direction file: the brand tile, then the one-colour mark in currentColor.
    for k in "abc":
        body = tiles[k] + f'<g transform="translate(64 0)">{monos[k]}</g>'
        w = 112
        if k == "c":
            body += f'<g transform="translate(128 0)">{lockup_tile}</g>'
            w = 128 + lockup_w
        label = f"harnessd logo direction {k.upper()}: {names[k]}"
        (out / files[k]).write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {fmt(w)} 48" '
            f'width="{fmt(w * 2)}" height="96" color="{LAMP_INK}" role="img" '
            f'aria-label="{label}"><title>{label}</title>{body}</svg>\n'
        )

    def icon(inner, px, w=MARK_SIZE):
        return (
            f'<svg viewBox="0 0 {fmt(w)} 48" width="{fmt(px * w / MARK_SIZE)}" height="{px}" '
            f'aria-hidden="true">{inner}</svg>'
        )

    def specimen(inner, kind):
        cells = "".join(
            f'<figure>{icon(inner, px)}<figcaption>{px}</figcaption></figure>'
            for px in (128, 32, 16)
        )
        return f'<div class="set {kind}"><p class="set-name">{kind_label[kind]}</p><div class="cells">{cells}</div></div>'

    kind_label = {"tile": "On the brand tile", "mono": "One colour"}
    notes = {
        "a": "A round lamp head, the coordinator, on a stand. The base bar spans two short "
        "feet, the harnesses. Lamp-ink on a tungsten tile.",
        "b": "The D-027 H with rounded ends and tighter proportions. A tungsten lamp fills "
        "the ring at the junction: the coordinator is the one lit point. On a rail-blue tile.",
        "c": "A lowercase h in Bricolage Grotesque. The counter is cut as one round lamp. "
        "Lamp-ink on a tungsten tile, with a Bricolage wordmark.",
    }
    rows = []
    for k in "abc":
        extra = ""
        if k == "c":
            extra = (
                '<div class="lockups"><p class="set-name">With the wordmark</p><div class="cells">'
                f"<figure>{icon(lockup_tile, 48, lockup_w)}<figcaption>Brand tile, 48</figcaption></figure>"
                f'<figure class="mono">{icon(lockup_mono, 48, lockup_w)}<figcaption>One colour, 48</figcaption></figure>'
                f'<figure class="mono">{icon(lockup_mono, 24, lockup_w)}<figcaption>One colour, 24</figcaption></figure>'
                "</div></div>"
            )
        rows.append(
            f'<section class="dir"><header><p class="key">{k.upper()}</p>'
            f"<h2>{names[k]}</h2><p>{notes[k]}</p><p class=\"file\">{files[k]}</p></header>"
            f'{specimen(tiles[k], "tile")}{specimen(monos[k], "mono")}{extra}</section>'
        )

    def theme_vars(t):
        v = SHEET[t]
        return f'--ground:{v["ground"]};--fg:{v["fg"]};--fg-2:{v["fg2"]};--line:{v["line"]};'

    fonts = "../../../docs/design/studio/fonts/"
    css = (
        f'@font-face{{font-family:"Bricolage Grotesque";src:url({fonts}bricolage-grotesque.woff2) format("woff2-variations");font-weight:200 800;font-stretch:75% 100%}}'
        f'@font-face{{font-family:"Schibsted Grotesk";src:url({fonts}schibsted-grotesk.woff2) format("woff2-variations");font-weight:400 900}}'
        f'@font-face{{font-family:"IBM Plex Mono";src:url({fonts}ibm-plex-mono-400.woff2) format("woff2");font-weight:400}}'
        f":root{{color-scheme:light;{theme_vars('light')}}}"
        f"@media (prefers-color-scheme:dark){{:root{{color-scheme:dark;{theme_vars('dark')}}}}}"
        "*{box-sizing:border-box}"
        'body{margin:0;background:var(--ground);color:var(--fg);font:14px/1.45 "Schibsted Grotesk",ui-sans-serif,system-ui,sans-serif}'
        ".sheet{width:1280px;padding:48px 56px 24px}"
        'h1,h2{font-family:"Bricolage Grotesque",ui-sans-serif,system-ui,sans-serif;font-weight:700;margin:0;letter-spacing:-0.01em}'
        "h1{font-size:36px;line-height:1.1}"
        ".lede{color:var(--fg-2);margin:8px 0 32px;max-width:96ch}"
        ".dir{display:grid;grid-template-columns:300px 1fr 1fr;column-gap:40px;row-gap:24px;align-items:end;border-top:1px solid var(--line);padding:28px 0}"
        ".dir header{align-self:start}"
        ".dir header p{margin:6px 0 0;color:var(--fg-2);max-width:34ch}"
        'h2{font-size:22px;font-stretch:84%}'
        '.key,.file,figcaption,.set-name{font:12px/1.3 "IBM Plex Mono",ui-monospace,monospace;color:var(--fg-2)}'
        ".dir header .key{margin:0 0 4px;color:var(--fg)}"
        ".set-name{margin:0 0 12px}"
        ".cells{display:flex;align-items:flex-end;gap:28px}"
        "figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:8px}"
        "svg{display:block}"
        ".mono svg{color:var(--fg)}"
        ".lockups{grid-column:2 / 4}"
    )
    html = (
        "<!doctype html>\n"
        '<html lang="en"><head><meta charset="utf-8">'
        "<title>harnessd logo directions A, B and C</title>"
        '<meta name="viewport" content="width=1280">'
        f"<style>{css}</style></head><body><main class=\"sheet\">"
        "<h1>Logo directions</h1>"
        '<p class="lede">Three directions for the harnessd mark, on the 48-unit grid. '
        "Each one shows at 128, 32 and 16 px, on its brand tile and in one colour. "
        "The page renders at 1x, so the small sizes show their real pixels.</p>"
        f"{''.join(rows)}</main></body></html>\n"
    )
    (out / "sheet.html").write_text(html)
    print("tokens:", json.dumps({"tungsten": TUNGSTEN, "lamp-ink": LAMP_INK, "rail-blue": RAIL_BLUE, "paper": RAIL_PAPER}))
    print("contrast:", json.dumps({
        "lamp-ink on tungsten": contrast(LAMP_INK, TUNGSTEN),
        "paper on rail-blue": contrast(RAIL_PAPER, RAIL_BLUE),
        "tungsten on rail-blue": contrast(TUNGSTEN, RAIL_BLUE),
        "tungsten tile on light ground": contrast(TUNGSTEN, SHEET["light"]["ground"]),
        "rail-blue tile on dark ground": contrast(RAIL_BLUE, SHEET["dark"]["ground"]),
    }))
    print("wrote", ", ".join(sorted([*files.values(), "sheet.html"])))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("target", nargs="?", default="brand", choices=["brand", "directions"])
    ap.add_argument("--font-dir", help="folder with the Inter 4.0 .otf files (brand target)")
    args = ap.parse_args()
    if args.target == "directions":
        build_directions(OUT / "directions")
        return
    if not args.font_dir:
        ap.error("the brand target needs --font-dir")
    font_dir = args.font_dir
    wm_font = os.path.join(font_dir, "InterDisplay-SemiBold.otf")
    tag_font = os.path.join(font_dir, "InterDisplay-Medium.otf")

    # Wordmark. Tracking -40/2048 em, then optical fixes by eye: open "rn" a touch,
    # and give the final "d" a hair more room so the accent reads as its own letter.
    word = Text(wm_font, "harnessd", track=-40, adjust={3: 6, 7: 14})
    xmin, ymin, xmax, ymax = word.bounds
    wm_h = 64.0  # the wordmark's height, ascender to baseline, in output units
    wm_scale = wm_h / (ymax - ymin)
    wm_w = (xmax - xmin) * wm_scale
    light, dark = (INK, ACCENT), (PAPER, ACCENT_DARK)
    files = {}

    def wordmark(theme, dx=0.0):
        return glyph_group(word, *theme, dx - xmin * wm_scale, -ymin * wm_scale, round(wm_scale, 6))

    files["wordmark.svg"] = svg(wm_w, wm_h, wordmark(light), "harnessd")
    files["wordmark-dark.svg"] = svg(wm_w, wm_h, wordmark(dark), "harnessd")

    # Mark alone, tight to its 48-unit grid.
    files["mark.svg"] = svg(MARK_SIZE, MARK_SIZE, mark_paths(INK), "harnessd")
    files["mark-dark.svg"] = svg(MARK_SIZE, MARK_SIZE, mark_paths(PAPER), "harnessd")

    # Lockup: the mark is 0.9 of the wordmark's height, centred on it, so its heavier
    # strokes do not outweigh the letters. The gap is 0.4 of the wordmark's height.
    mark_h = wm_h * 0.9
    gap = wm_h * 0.4
    lockup_w = mark_h + gap + wm_w

    def lockup(theme):
        mark = mark_paths(theme[0], 0, (wm_h - mark_h) / 2, mark_h / MARK_SIZE)
        return mark + wordmark(theme, mark_h + gap)

    files["lockup.svg"] = svg(lockup_w, wm_h, lockup(light), "harnessd")
    files["lockup-dark.svg"] = svg(lockup_w, wm_h, lockup(dark), "harnessd")

    # App icon: a 512 tile, radius 112 (about 22 percent), mark 240 wide.
    files["app-icon.svg"] = svg(512, 512, tile(512, 112, 240), "harnessd")
    # Square tile for the 180 px touch icon: the OS rounds the corners itself.
    files["src/touch-icon.svg"] = svg(512, 512, tile(512, 0, 240), "harnessd")
    # Small tile for the 16 and 32 px PNGs: the small mark fills 12 of 16 pixels.
    files["src/favicon-tile.svg"] = svg(16, 16, tile(16, 3, 12, MARK_SMALL), "harnessd")

    # favicon.svg: the bare mark, ink on light tabs and paper on dark ones.
    files["favicon.svg"] = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="harnessd">'
        "<title>harnessd</title>"
        f"<style>path{{fill:{INK}}}@media (prefers-color-scheme:dark){{path{{fill:{PAPER}}}}}</style>"
        f'<path fill-rule="evenodd" d="{mark_d(8, 8)}"/></svg>\n'
    )

    # Social preview, 1280x640: the lockup and the tagline, all as paths.
    width, height = 1280, 640
    lockup_scale = 1.75  # 112 px tall
    tag = Text(tag_font, "One harness to rule them all.", track=-10)
    txmin, _, txmax, _ = tag.bounds
    tag_scale = 40 / tag.upm  # 40 px type
    tag_w = (txmax - txmin) * tag_scale
    tag_body = "".join(f'<path d="{d}"/>' for d in tag.glyphs)
    body = (
        f'<rect width="{width}" height="{height}" fill="{PAPER}"/>'
        f'<g transform="translate({fmt((width - lockup_w * lockup_scale) / 2)} 236) '
        f'scale({lockup_scale})">{lockup(light)}</g>'
        f'<g fill="{MUTED}" transform="translate({fmt((width - tag_w) / 2 - txmin * tag_scale)} 432) '
        f'scale({tag_scale})">{tag_body}</g>'
    )
    files["src/social-preview.svg"] = svg(width, height, body, "harnessd: One harness to rule them all.")

    for name, text in files.items():
        (OUT / name).write_text(text)

    pairs = {
        "ink on paper": (INK, PAPER),
        "ink on white": (INK, "#FFFFFF"),
        "paper on ink": (PAPER, INK),
        "accent on #0D1117 (do not use)": (ACCENT, "#0D1117"),
        "accent on paper": (ACCENT, PAPER),
        "accent on white": (ACCENT, "#FFFFFF"),
        "accent-dark on ink": (ACCENT_DARK, INK),
        "accent-dark on #0D1117": (ACCENT_DARK, "#0D1117"),
        "paper on #0D1117": (PAPER, "#0D1117"),
        "muted on paper": (MUTED, PAPER),
    }
    print(json.dumps({k: contrast(*v) for k, v in pairs.items()}, indent=2))
    print("wrote", ", ".join(sorted(files)))


if __name__ == "__main__":
    main()
