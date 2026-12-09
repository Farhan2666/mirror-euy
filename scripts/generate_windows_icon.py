#!/usr/bin/env python3
"""Generate a true-color, multi-resolution Windows .ico from the canonical logo.

This is a build-only asset operation; video, audio and stream settings are untouched.
Requires Pillow. Usage:
  python scripts/generate_windows_icon.py --source public/logo.png --dest public/icon.ico
"""

import argparse
from pathlib import Path

from PIL import Image

ICON_SIZES = (16, 24, 32, 48, 64, 128, 256)
BASE_SIZE = 1024
LOGO_FRACTION = 0.94


def generate_icon(source: Path, dest: Path) -> None:
    with Image.open(source) as opened:
        logo = opened.convert('RGBA')

    # Ignore almost-transparent edge speckles while keeping the actual drawing.
    alpha = logo.getchannel('A')
    bounds = alpha.point(lambda value: 255 if value >= 16 else 0).getbbox()
    if not bounds:
        raise ValueError(f'Logo has no visible pixels: {source}')
    logo = logo.crop(bounds)

    # Preserve the artwork's proportions and its transparent rounded corners.
    # The USB cable runs beneath the shield, so leave margin on every side.
    artwork_size = int(BASE_SIZE * LOGO_FRACTION)
    ratio = min(artwork_size / logo.width, artwork_size / logo.height)
    scaled = logo.resize((max(1, round(logo.width * ratio)),
                          max(1, round(logo.height * ratio))), Image.Resampling.LANCZOS)
    canvas = Image.new('RGBA', (BASE_SIZE, BASE_SIZE), (0, 0, 0, 0))
    canvas.alpha_composite(scaled, ((BASE_SIZE - scaled.width) // 2,
                                    (BASE_SIZE - scaled.height) // 2))

    dest.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dest, format='ICO', sizes=[(size, size) for size in ICON_SIZES])
    verify_icon(dest)


def verify_icon(icon_file: Path) -> None:
    with Image.open(icon_file) as icon:
        available = icon.ico.sizes()
        for dimension in ICON_SIZES:
            size = (dimension, dimension)
            if size not in available:
                raise ValueError(f'ICO is missing {dimension}x{dimension}')
            frame = icon.ico.getimage(size).convert('RGBA')
            min_alpha, max_alpha = frame.getchannel('A').getextrema()
            if min_alpha != 0 or max_alpha != 255:
                raise ValueError(f'Invalid alpha in {dimension}x{dimension}: {min_alpha}, {max_alpha}')
            if not frame.getbbox():
                raise ValueError(f'Empty frame: {dimension}x{dimension}')
            # Guard against the old ICO, whose mask made every pixel invisible.
            colors = frame.getcolors(maxcolors=dimension * dimension) or []
            colorful = any(a > 128 and max(g, b) > r + 20
                           for count, (r, g, b, a) in colors)
            if not colorful:
                raise ValueError(f'No visible turquoise artwork at {dimension}x{dimension}')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=Path('public/logo.png'))
    parser.add_argument('--dest', type=Path, default=Path('public/icon.ico'))
    args = parser.parse_args()
    generate_icon(args.source, args.dest)
    print(f'Created validated Windows ICO: {args.dest} ({args.dest.stat().st_size:,} bytes), sizes: {ICON_SIZES}')


if __name__ == '__main__':
    main()
