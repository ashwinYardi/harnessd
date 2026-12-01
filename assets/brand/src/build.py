"""Generate the harnessd brand SVGs.

Usage, from the repo root:
    python3 assets/brand/src/build.py
    node assets/brand/src/render.mjs     # PNGs, needs Playwright with Chromium

The directions target writes the logo direction sheet to assets/brand/directions/ only.
It rewrites no other brand file:
    pip install fonttools brotli uharfbuzz skia-pathops
    python3 assets/brand/src/build.py directions
    node assets/brand/src/render.mjs directions

Every letter is converted to an SVG path, so no file depends on an installed font.
Font: Bricolage Grotesque, SIL Open Font License 1.1.
"""

import argparse
import json
from pathlib import Path

from xml.etree import ElementTree as ET

OUT = Path(__file__).resolve().parent.parent

MARK_SIZE = 48


def fmt(v):
    v = round(v, 2)
    return str(int(v)) if v == int(v) else str(v)


class Text:
    """Shapes a string with HarfBuzz (kerning on) and returns one path per glyph."""

    def __init__(self, fontfile, text, track=0):
        import uharfbuzz as hb
        from fontTools.pens.boundsPen import BoundsPen
        from fontTools.pens.svgPathPen import SVGPathPen
        from fontTools.pens.transformPen import TransformPen
        from fontTools.ttLib import TTFont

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
        for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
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


def contrast(a, b):
    def lum(h):
        c = [int(h[i : i + 2], 16) / 255 for i in (1, 3, 5)]
        c = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c]
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

    la, lb = sorted((lum(a), lum(b)), reverse=True)
    return round((la + 0.05) / (lb + 0.05), 2)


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
    from fontTools.pens.svgPathPen import SVGPathPen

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

    from fontTools.ttLib import TTFont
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
    from fontTools.pens.boundsPen import BoundsPen
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.ttLib import TTFont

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


def build_brand():
    # Use the approved outlines and tile directly from the direction sheet.
    ns = {"svg": "http://www.w3.org/2000/svg"}
    directions = OUT / "directions"
    a = ET.parse(directions / "a-work-lamp.svg").getroot()
    c = ET.parse(directions / "c-cue-monogram.svg").getroot()
    tile_rect = a.find("svg:rect", ns).attrib
    tile_group = a.find("svg:g", ns)
    lamp = tile_group.find("svg:path", ns)
    picked_word = c.find("svg:g[@transform='translate(128 0)']/svg:g[@fill='currentColor']", ns)
    lockup_w = float(c.attrib["viewBox"].split()[2]) - 128
    word_paths = "".join(f'<path d="{path.attrib["d"]}"/>' for path in picked_word)
    word_transform = picked_word.attrib["transform"]

    def mark(fill):
        return f'<path fill="{fill}" d="{lamp.attrib["d"]}"/>'

    def wordmark(fill):
        return f'<g fill="{fill}" transform="{word_transform}">{word_paths}</g>'

    def tile(rounded=True):
        radius = f' rx="{tile_rect["rx"]}"' if rounded else ""
        return (
            f'<rect width="48" height="48"{radius} fill="{tile_rect["fill"]}"/>'
            f'<g transform="{tile_group.attrib["transform"]}">{mark(lamp.attrib["fill"])}</g>'
        )

    files = {}
    brand_colors = {"": oklch_hex(0.27, 0.04, 262), "-dark": TUNGSTEN}
    for suffix, fill in brand_colors.items():
        word = wordmark(fill)
        files[f"mark{suffix}.svg"] = svg(48, 48, mark(fill), "harnessd")
        # The sheet puts the word at x=62 and its top at y=11.
        standalone_word = f'<g transform="translate(-62 -11)">{word}</g>'
        files[f"wordmark{suffix}.svg"] = svg(lockup_w - 62, 26, standalone_word, "harnessd")
        files[f"lockup{suffix}.svg"] = svg(lockup_w, 48, mark(fill) + word, "harnessd")

    files["favicon.svg"] = svg(48, 48, tile(), "harnessd")
    files["src/favicon-tile.svg"] = files["favicon.svg"]
    scale = 512 / MARK_SIZE
    files["app-icon.svg"] = svg(512, 512, f'<g transform="scale({scale})">{tile()}</g>', "harnessd")
    files["src/touch-icon.svg"] = svg(512, 512, f'<g transform="scale({scale})">{tile(False)}</g>', "harnessd")

    width, height, scale = 1280, 640, 2.75
    x, y = (width - lockup_w * scale) / 2, (height - MARK_SIZE * scale) / 2
    social = (
        f'<rect width="{width}" height="{height}" fill="{SHEET["light"]["ground"]}"/>'
        f'<g transform="translate({fmt(x)} {fmt(y)}) scale({scale})">'
        f'{mark(brand_colors[""])}{wordmark(brand_colors[""])}</g>'
    )
    files["src/social-preview.svg"] = svg(width, height, social, "harnessd")

    for name, content in files.items():
        (OUT / name).write_text(content)
    app_favicon = OUT.parent.parent / "packages/ui/app/public/favicon.svg"
    app_favicon.write_text(files["favicon.svg"])
    print("wrote", ", ".join(sorted(files)), "and the app favicon")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("target", nargs="?", default="brand", choices=["brand", "directions"])
    if ap.parse_args().target == "directions":
        build_directions(OUT / "directions")
    else:
        build_brand()


if __name__ == "__main__":
    main()
