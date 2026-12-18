"""Generate the minimini logo: three lowercase "m"s, each smaller than the
last - "mini mini", and a context getting compacted.

    python assets/make_logo.py        # writes assets/*.svg

Each "m" is one stroked path (three stems, two arches) with round caps, so
the whole logo is plain shapes with no font dependency.
"""

from pathlib import Path

OUT = Path(__file__).resolve().parent

MINT = "#2DD4BF"
VIOLET = "#8B5CF6"
INK = "#15131F"
PAPER = "#F7F6FB"

# Size of each successive "m" relative to the first.
SCALES = (1.0, 0.6, 0.36)


def m_path(x: float, y: float, r: float, h: float) -> str:
    """An "m" with arch radius r and height h; (x, y) is the bottom of the
    left stem. Absolute coordinates, so one gradient spans every "m"."""
    top = y - (h - r)
    return (
        f"M{x:.1f},{y:.1f} V{top:.1f} A{r:.1f},{r:.1f} 0 0 1 {x + 2 * r:.1f},{top:.1f} V{y:.1f} "
        f"M{x + 2 * r:.1f},{top:.1f} A{r:.1f},{r:.1f} 0 0 1 {x + 4 * r:.1f},{top:.1f} V{y:.1f}"
    )


def mms(x0: float, baseline: float, r: float, h: float, stroke: float, gap: float):
    """Shrinking row of m's. Returns (svg elements, right edge incl. stroke)."""
    parts, x = [], x0
    for s in SCALES:
        half = stroke * s / 2
        x += half
        parts.append(f'<path d="{m_path(x, baseline, r * s, h * s)}" stroke-width="{stroke * s:.1f}"/>')
        x += 4 * r * s + half + gap * s
    return "\n    ".join(parts), x - gap * SCALES[-1]


def shadow(dy: float, blur: float, opacity: float) -> str:
    """Soft drop shadow under each "m"."""
    return (
        f'<filter id="s" x="-20%" y="-20%" width="140%" height="150%">'
        f'<feDropShadow dx="0" dy="{dy}" stdDeviation="{blur}" flood-color="#000" flood-opacity="{opacity}"/>'
        f"</filter>"
    )


def gradient(x1: float, x2: float) -> str:
    return (
        f'<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="{x1}" y1="0" x2="{x2}" y2="0">'
        f'<stop offset="0" stop-color="{MINT}"/><stop offset="1" stop-color="{VIOLET}"/>'
        f"</linearGradient>"
    )


def icon(size: int = 512) -> str:
    r, h, stroke, gap = 42, 180, 40, 30
    row, right = mms(0, 0, r, h, stroke, gap)
    width = right
    x0 = (size - width) / 2
    baseline = size / 2 + h / 2
    row, _ = mms(x0, baseline, r, h, stroke, gap)
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">
  <title>minimini</title>
  <defs>{gradient(x0, x0 + width)}{shadow(10, 9, 0.55)}</defs>
  <rect width="{size}" height="{size}" rx="{size * 0.22:.0f}" fill="{INK}"/>
  <g fill="none" stroke="url(#g)" stroke-linecap="round" stroke-linejoin="round" filter="url(#s)">
    {row}
  </g>
</svg>
"""


def mark() -> str:
    """Just the shrinking m's, no background tile; tight viewBox."""
    r, h, stroke, gap = 42, 180, 40, 30
    pad = 16  # breathing room for the drop shadow
    row, right = mms(pad, pad + h, r, h, stroke, gap)
    width, height = right + 2 * pad, h + 2 * pad
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width:.0f} {height:.0f}">
  <title>minimini</title>
  <defs>{gradient(pad, pad + right)}{shadow(8, 8, 0.35)}</defs>
  <g fill="none" stroke="url(#g)" stroke-linecap="round" stroke-linejoin="round" filter="url(#s)">
    {row}
  </g>
</svg>
"""


def wordmark(dark: bool) -> str:
    """Shrinking m's plus the name, for the README header."""
    w, hgt = 1000, 260
    r, h, stroke, gap = 30, 130, 28, 22
    baseline = hgt / 2 + h / 2
    row, right = mms(40, baseline, r, h, stroke, gap)
    text = PAPER if dark else INK
    sub = "#A9A6BD" if dark else "#5B5870"
    tx = right + 56
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {hgt}" width="{w}" height="{hgt}">
  <title>minimini</title>
  <defs>{gradient(40, right)}{shadow(6, 6, 0.5 if dark else 0.22)}</defs>
  <g fill="none" stroke="url(#g)" stroke-linecap="round" stroke-linejoin="round" filter="url(#s)">
    {row}
  </g>
  <text x="{tx:.0f}" y="{hgt / 2 + 18:.0f}" fill="{text}" font-family="Inter, 'Segoe UI', system-ui, sans-serif"
        font-size="96" font-weight="700" letter-spacing="-2">minimini</text>
  <text x="{tx + 4:.0f}" y="{hgt / 2 + 66:.0f}" fill="{sub}" font-family="Inter, 'Segoe UI', system-ui, sans-serif"
        font-size="30" font-weight="500">fast, LLM-free context compaction</text>
</svg>
"""


if __name__ == "__main__":
    (OUT / "logo.svg").write_text(icon(), encoding="utf-8", newline='\n')
    (OUT / "mark.svg").write_text(mark(), encoding="utf-8", newline='\n')
    (OUT / "wordmark-light.svg").write_text(wordmark(dark=False), encoding="utf-8", newline='\n')
    (OUT / "wordmark-dark.svg").write_text(wordmark(dark=True), encoding="utf-8", newline='\n')
    print("wrote", ", ".join(p.name for p in sorted(OUT.glob("*.svg"))))
