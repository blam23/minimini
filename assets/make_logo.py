"""Generate the minimini wordmark and favicon monogram in the Paper theme.

    python assets/make_logo.py        # writes assets/*.svg

The `*-path.svg` files next to these are the same artwork with the text
converted to outlines (no font dependency). The README and the docs site use
those; this script only writes the font-based sources.
"""

from pathlib import Path

OUT = Path(__file__).resolve().parent

INK = "#1C1917"
DARK_FG = "#E7E5E4"
MUTED_LIGHT = "#57534E"
MUTED_DARK = "#A8A29E"


def monogram(size: int = 512) -> str:
    """Minimal serif 'm' monogram for favicon / social preview."""
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="{size}" height="{size}">
  <title>minimini</title>
  <style>text{{fill:{INK}}}@media(prefers-color-scheme:dark){{text{{fill:{DARK_FG}}}}}</style>
  <text x="64" y="88" text-anchor="middle" font-family="ui-serif, Georgia, 'Iowan Old Style', serif"
        font-size="96" font-weight="600" letter-spacing="-2">m</text>
</svg>
"""


def wordmark(dark: bool) -> str:
    """Plain typographic wordmark for the README header."""
    fg = DARK_FG if dark else INK
    sub = MUTED_DARK if dark else MUTED_LIGHT
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 180" width="680" height="180">
  <title>minimini</title>
  <text x="340" y="96" text-anchor="middle" fill="{fg}"
        font-family="ui-serif, Georgia, 'Iowan Old Style', serif"
        font-size="96" font-weight="600" letter-spacing="-3">minimini</text>
  <text x="340" y="142" text-anchor="middle" fill="{sub}"
        font-family="ui-monospace, 'Cascadia Code', Consolas, monospace"
        font-size="22" font-weight="400">fast, LLM-free context compaction</text>
</svg>
"""


if __name__ == "__main__":
    (OUT / "logo.svg").write_text(monogram(), encoding="utf-8", newline="\n")
    (OUT / "mark.svg").write_text(monogram(128), encoding="utf-8", newline="\n")
    (OUT / "wordmark-light.svg").write_text(wordmark(dark=False), encoding="utf-8", newline="\n")
    (OUT / "wordmark-dark.svg").write_text(wordmark(dark=True), encoding="utf-8", newline="\n")
    print("wrote", ", ".join(p.name for p in sorted(OUT.glob("*.svg"))))
