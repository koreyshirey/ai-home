#!/usr/bin/env python3
"""Render the AI Home app icon set from a single drawing (Pillow only).

Writes to public/: icon-192.png, icon-512.png, icon-maskable-512.png (extra
safe-area padding for Android masks) and apple-touch-icon.png (180, opaque,
square: iOS rounds it itself). Run after changing the mark:
    python3 scripts/make-icons.py
"""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "public"
BG = (11, 15, 20)
BG2 = (22, 30, 40)
AMBER = (245, 158, 11)
INK = (228, 228, 231)


def draw_mark(size: int, pad: float, rounded: bool) -> Image.Image:
    """The mark: a roof-line chevron (home) over a baseline, with a spark (AI)."""
    ss = 4  # supersample for clean edges
    S = size * ss
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # background: rounded square with a soft vertical gradient
    for y in range(S):
        t = y / S
        c = tuple(int(BG[i] * (1 - t) + BG2[i] * t) for i in range(3)) + (255,)
        d.line([(0, y), (S, y)], fill=c)
    if rounded:
        mask = Image.new("L", (S, S), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=255)
        img.putalpha(mask)
    d = ImageDraw.Draw(img)
    # geometry inside the padded box
    p = S * pad
    w = S - 2 * p
    stroke = int(w * 0.11)
    apex = (S / 2, p + w * 0.14)
    left = (p + w * 0.12, p + w * 0.62)
    right = (S - p - w * 0.12, p + w * 0.62)
    # roof chevron
    d.line([left, apex, right], fill=AMBER + (255,), width=stroke, joint="curve")
    for pt in (left, apex, right):
        d.ellipse([pt[0] - stroke / 2, pt[1] - stroke / 2, pt[0] + stroke / 2, pt[1] + stroke / 2], fill=AMBER + (255,))
    # baseline (the floor)
    y0 = p + w * 0.80
    d.rounded_rectangle([p + w * 0.26, y0 - stroke / 2, S - p - w * 0.26, y0 + stroke / 2], radius=stroke // 2, fill=AMBER + (255,))
    # spark: the AI, a small four-point star under the roof
    cx, cy = S / 2, p + w * 0.50
    r = w * 0.085
    pts = []
    for k in range(8):
        import math
        ang = math.pi / 4 * k - math.pi / 2
        rr = r if k % 2 == 0 else r * 0.38
        pts.append((cx + rr * math.cos(ang), cy + rr * math.sin(ang)))
    d.polygon(pts, fill=INK + (255,))
    return img.resize((size, size), Image.LANCZOS)


OUT.mkdir(exist_ok=True)
draw_mark(512, 0.16, rounded=True).save(OUT / "icon-512.png")
draw_mark(192, 0.16, rounded=True).save(OUT / "icon-192.png")
# maskable: the OS crops to its own shape; keep the mark inside the inner 80 %
draw_mark(512, 0.26, rounded=False).save(OUT / "icon-maskable-512.png")
# apple-touch-icon: opaque square, iOS applies the rounding
apple = draw_mark(180, 0.16, rounded=False).convert("RGB")
apple.save(OUT / "apple-touch-icon.png")
print("icons written to", OUT)
