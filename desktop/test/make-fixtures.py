#!/usr/bin/env python3
"""
desktop/test/make-fixtures.py

Boundary-case files for the desktop preview tests: images with extreme
dimensions, files that lie about what they are, text in other encodings,
PDFs of different sizes, and files that did not finish downloading.

Everything is generated here, so the set stays the same from run to run and
nothing large has to be kept in the repository. Needs Pillow:

    python3 -m pip install Pillow

    python3 desktop/test/make-fixtures.py <output directory>
"""

import os
import random
import struct
import sys
import zlib

from PIL import Image

# We mean to make images far beyond the usual limit.
Image.MAX_IMAGE_PIXELS = None

out = sys.argv[1]
os.makedirs(out, exist_ok=True)


def report(name, note=""):
    print(f"{name:22s} {os.path.getsize(os.path.join(out, name)) / 1e6:7.2f} MB  {note}")


def noisy(width, height, seed=1):
    """A repeatable photo-like texture: cheap to make, expensive to compress."""
    rng = random.Random(seed)
    tile = bytes(rng.getrandbits(8) for _ in range(256 * 256 * 3))
    return Image.frombytes("RGB", (256, 256), tile).resize((width, height), Image.BILINEAR)


# ── images ──────────────────────────────────────────────────────────────────

# A plausible large phone photo: 50 megapixels.
noisy(8192, 6144).save(os.path.join(out, "photo-50mp.jpg"), quality=85)
report("photo-50mp.jpg", "8192x6144")

# 400 megapixels in a few megabytes: small to store, huge to decode.
Image.new("RGB", (20000, 20000), (30, 120, 200)).save(
    os.path.join(out, "wide-20000x20000.jpg"), quality=20)
report("wide-20000x20000.jpg", "20000x20000, almost empty")

# A PNG whose header claims 30000x30000 but that carries a few rows of pixels.
small = os.path.join(out, "_small.png")
Image.new("RGB", (64, 48), (200, 60, 60)).save(small)
data = bytearray(open(small, "rb").read())
data[16:20], data[20:24] = struct.pack(">I", 30000), struct.pack(">I", 30000)
data[29:33] = struct.pack(">I", zlib.crc32(bytes(data[12:29])) & 0xFFFFFFFF)
os.remove(small)
open(os.path.join(out, "fake-30000.png"), "wb").write(data)
report("fake-30000.png", "claims 30000x30000")

# A download that did not finish.
raw = open(os.path.join(out, "photo-50mp.jpg"), "rb").read()
open(os.path.join(out, "photo-cut.jpg"), "wb").write(raw[: len(raw) * 55 // 100])
report("photo-cut.jpg", "truncated")

# Animation: many frames.
frames = [Image.new("RGB", (800, 600), (i * 37 % 255, 90, 200 - i * 29 % 180)) for i in range(400)]
frames[0].save(os.path.join(out, "many-frames.gif"), save_all=True,
               append_images=frames[1:], duration=30, loop=0)
report("many-frames.gif", "400 frames")


# ── PDFs ────────────────────────────────────────────────────────────────────

def pdf(path, pages, title, cut=None):
    """A minimal valid PDF: `pages` pages, one line of text on each."""
    objs = []

    def add(body):
        objs.append(body)
        return len(objs)

    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    streams = [add(f"<< /Length {len(c)} >>\nstream\n{c}\nendstream") for c in
               (f"BT /F1 22 Tf 60 740 Td ({title} - page {i + 1} of {pages}) Tj ET"
                for i in range(pages))]
    page_ids = [add(f"<< /Type /Page /Parent {{PAGES}} /MediaBox [0 0 612 792] "
                    f"/Resources << /Font << /F1 1 0 R >> >> /Contents {s} 0 R >>")
                for s in streams]
    pages_id = add("<< /Type /Pages /Kids ["
                   + " ".join(f"{p} 0 R" for p in page_ids) + f"] /Count {pages} >>")
    for pid in page_ids:
        objs[pid - 1] = objs[pid - 1].replace("{PAGES}", f"{pages_id} 0 R")
    add(f"<< /Type /Catalog /Pages {pages_id} 0 R >>")

    data = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(data))
        data += f"{i} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(data)
    data += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    data += "".join(f"{o:010d} 00000 n \n" for o in offsets).encode()
    data += (f"trailer\n<< /Size {len(objs) + 1} /Root {len(objs)} 0 R >>\n"
             f"startxref\n{xref}\n%%EOF\n").encode()
    open(path, "wb").write(data[:cut] if cut else data)


pdf(os.path.join(out, "doc.pdf"), 12, "Instbyte test document")
report("doc.pdf", "12 pages")
pdf(os.path.join(out, "big.pdf"), 3000, "Reference")
report("big.pdf", "3000 pages")
raw = open(os.path.join(out, "big.pdf"), "rb").read()
open(os.path.join(out, "cut.pdf"), "wb").write(raw[: len(raw) // 3])
report("cut.pdf", "truncated to a third")


# ── text in other encodings, and files that are not what they say ──────────

rng = random.Random(7)
open(os.path.join(out, "garbage.pdf"), "wb").write(
    b"%PDF-1.7\n" + bytes(rng.getrandbits(8) for _ in range(300000)))
report("garbage.pdf", "PDF header, random bytes")

text = "Instbyte 测试文本，第一行\nsecond line: café, déjà vu\n" * 60
open(os.path.join(out, "gbk.txt"), "wb").write(text.encode("gbk"))
report("gbk.txt", "GBK")
open(os.path.join(out, "utf16.txt"), "wb").write(b"\xff\xfe" + text.encode("utf-16-le"))
report("utf16.txt", "UTF-16 LE with BOM")
open(os.path.join(out, "cp1252.txt"), "wb").write("café déjà vu — résumé\n".encode("cp1252") * 200)
report("cp1252.txt", "Windows-1252")
open(os.path.join(out, "binary.log"), "wb").write(bytes(rng.getrandbits(8) for _ in range(40000)))
report("binary.log", "random bytes")

with open(os.path.join(out, "long.txt"), "w") as f:
    f.write("".join(f"line {i:04d}: the quick brown fox jumps over the lazy dog\n" for i in range(300)))
report("long.txt", "300 lines, under the preview limit")
with open(os.path.join(out, "huge.txt"), "w") as f:
    f.write("x" * 80000)
report("huge.txt", "80 KB, over the preview limit")
with open(os.path.join(out, "notes.md"), "w") as f:
    f.write('# Notes\n\nSome **bold** text.\n\n'
            '<script>window.__xss = (window.__xss || 0) + 100</script>\n\n'
            '<img src=x onerror="window.__xss = (window.__xss || 0) + 100">\n\n'
            '```js\nlet x = 1;\n```\n')
report("notes.md", "markdown with script inside")
with open(os.path.join(out, "min.js"), "w") as f:
    f.write("(function(){var a_b_c=" + "x_y" * 10000 + "})();")
report("min.js", "40 KB on one line")
open(os.path.join(out, "empty.txt"), "w").close()
report("empty.txt", "0 bytes")