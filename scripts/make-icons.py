#!/usr/bin/env python3
"""
scripts/make-icons.py — draw the desktop app's icons from scratch.

The project logo is a ring with four dots. Tracing the 128px PNG would blur on
the way up to 1024px, so the shapes are redrawn as geometry at the measured
proportions and downsampled from a 4x render instead.

    python3 scripts/make-icons.py        # needs Pillow

Output (committed, so builds do not depend on Pillow):
    desktop/ui/logo.png                  app artwork for the local pages
    src-tauri/icons/app-icon.png         1024px source for `npx tauri icon`
    src-tauri/icons/tray-template.rgba   menu-bar icon, 44x44 RGBA (2x of 22pt)
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
ICON_DIR = ROOT / "src-tauri" / "icons"
UI_DIR = ROOT / "desktop" / "ui"

# Logo geometry, relative to a unit canvas (measured from client/assets/logo.png)
RING_RADIUS = 40 / 128
RING_STROKE = 5 / 128
DOT_RADIUS = 13.3 / 128

TILE_TOP = (39, 45, 68)      # slightly lifted, so the tile does not look flat
TILE_BOTTOM = (17, 24, 39)   # Instbyte's default primary colour, #111827
TILE = 824 / 1024            # macOS places the rounded tile on this grid
CORNER = 5                   # superellipse exponent for the continuous-curvature look


def superellipse_mask(size, box, exponent):
    """Anti-aliased squircle filling `box` (fraction of the canvas)."""
    mask = Image.new("L", (size, size), 0)
    pixels = mask.load()
    low, high = (1 - box) / 2 * size, (1 + box) / 2 * size
    a = (high - low) / 2
    cx = cy = size / 2
    for y in range(int(low), int(high) + 1):
        for x in range(int(low), int(high) + 1):
            value = abs((x + 0.5 - cx) / a) ** exponent + abs((y + 0.5 - cy) / a) ** exponent
            if value <= 1:
                pixels[x, y] = 255
    return mask


def draw_logo(draw, size, diameter, color, stroke_scale=1.0, dot_scale=1.0):
    """Ring with four dots, centred, with the given outer diameter."""
    unit = diameter / (2 * (RING_RADIUS + DOT_RADIUS))
    centre = size / 2
    ring = RING_RADIUS * unit
    stroke = max(1, round(RING_STROKE * unit * stroke_scale))
    dot = DOT_RADIUS * unit * dot_scale

    draw.ellipse(
        [centre - ring, centre - ring, centre + ring, centre + ring],
        outline=color, width=stroke,
    )
    for dx, dy in ((0, -1), (0, 1), (-1, 0), (1, 0)):
        x, y = centre + dx * ring, centre + dy * ring
        draw.ellipse([x - dot, y - dot, x + dot, y + dot], fill=color)


def tile(size):
    """The rounded macOS tile with a top-to-bottom gradient."""
    supersampled = size * 2
    gradient = Image.new("RGBA", (1, supersampled))
    for y in range(supersampled):
        t = y / (supersampled - 1)
        gradient.putpixel(
            (0, y),
            tuple(round(top + (bottom - top) * t) for top, bottom in zip(TILE_TOP, TILE_BOTTOM)) + (255,),
        )
    tile_image = gradient.resize((supersampled, supersampled), Image.BILINEAR)
    tile_image.putalpha(superellipse_mask(supersampled, TILE, CORNER))
    return tile_image.resize((size, size), Image.LANCZOS)


def app_icon(size=1024):
    scale = 4
    canvas = tile(size * scale)
    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    draw_logo(ImageDraw.Draw(layer), canvas.width, canvas.width * TILE * 0.53, (255, 255, 255, 255), stroke_scale=0.92)
    canvas.alpha_composite(layer)
    return canvas.resize((size, size), Image.LANCZOS)


def tray_template(points=22, scale=2):
    """Black glyph with alpha — macOS recolours it for light and dark bars."""
    size = points * scale
    supersampled = size * 8
    image = Image.new("RGBA", (supersampled, supersampled), (0, 0, 0, 0))
    # Slightly finer than the logo: at 18pt the dots otherwise swallow the ring.
    draw_logo(ImageDraw.Draw(image), supersampled, supersampled * 0.88, (0, 0, 0, 255), stroke_scale=1.0, dot_scale=0.88)
    return image.resize((size, size), Image.LANCZOS)


def main():
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    UI_DIR.mkdir(parents=True, exist_ok=True)

    icon = app_icon()
    icon.save(ICON_DIR / "app-icon.png", optimize=True)
    icon.resize((128, 128), Image.LANCZOS).save(UI_DIR / "logo.png", optimize=True)

    tray = tray_template()
    (ICON_DIR / "tray-template.rgba").write_bytes(tray.tobytes())
    tray.save(ICON_DIR / "tray-template.png", optimize=True)  # for looking at

    print(f"app-icon.png {icon.size}, tray {tray.size}, logo.png 128x128 written")


if __name__ == "__main__":
    main()