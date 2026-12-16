"""生成桌面端应用图标：深墨绿圆角方块 + 薄荷色终端提示符 ›_。

用法：python desktop/scripts/make-icon.py
产物：desktop/assets/icon.png（512px）与 desktop/assets/icon.ico（多尺寸）。
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
S = 2048  # 超采样画布，最后降采样到 512/256 等尺寸
MARGIN = 96
RADIUS = 440


def lerp(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))  # type: ignore[return-value]


def gradient(size: tuple[int, int], start: tuple[int, int, int], end: tuple[int, int, int], vertical: bool) -> Image.Image:
    w, h = size
    img = Image.new("RGB", size)
    px = img.load()
    span = h if vertical else w
    for i in range(span):
        color = lerp(start, end, i / max(span - 1, 1))
        if vertical:
            for x in range(w):
                px[x, i] = color
        else:
            for y in range(h):
                px[i, y] = color
    return img


def main() -> None:
    ASSETS.mkdir(parents=True, exist_ok=True)

    # 圆角底板：斜向由墨蓝过渡到墨绿
    base_mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(base_mask).rounded_rectangle((MARGIN, MARGIN, S - MARGIN, S - MARGIN), radius=RADIUS, fill=255)

    bg = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    top = gradient((S, S), (16, 24, 38), (9, 30, 32), vertical=True)
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((S * 0.25, S * 0.30, S * 1.05, S * 1.10), fill=(45, 212, 191, 74))
    glow = glow.filter(ImageFilter.GaussianBlur(240))
    top_rgba = Image.alpha_composite(top.convert("RGBA"), glow)
    bg.paste(top_rgba, (0, 0), base_mask)

    draw = ImageDraw.Draw(bg)
    # 内描边，给深色图标一点边缘光
    draw.rounded_rectangle(
        (MARGIN + 5, MARGIN + 5, S - MARGIN - 5, S - MARGIN - 5),
        radius=RADIUS - 4,
        outline=(167, 243, 208, 64),
        width=8,
    )

    # 提示符 ›：两段圆头折线
    mint = (94, 234, 212)
    mint_bright = (167, 243, 208)
    stroke = 108
    chevron = [(S * 0.30, S * 0.335), (S * 0.475, S * 0.50), (S * 0.30, S * 0.665)]
    underline = [(S * 0.56, S * 0.665), (S * 0.715, S * 0.665)]

    glyph = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(glyph)
    gdraw.line(chevron, fill=mint + (255,), width=stroke, joint="curve")
    gdraw.line(underline, fill=mint_bright + (255,), width=stroke)
    for x, y in [chevron[0], chevron[-1], underline[0], underline[-1]]:
        r = stroke / 2
        gdraw.ellipse((x - r, y - r, x + r, y + r), fill=(mint if (x, y) in (chevron[0], chevron[-1]) else mint_bright) + (255,))
    # 用圆头折线重新盖住连接处的缺口
    gdraw.ellipse((chevron[1][0] - stroke / 2, chevron[1][1] - stroke / 2, chevron[1][0] + stroke / 2, chevron[1][1] + stroke / 2), fill=mint + (255,))

    # 轻微外发光
    shadow = glyph.filter(ImageFilter.GaussianBlur(34))
    glow_alpha = shadow.getchannel("A").point(lambda v: int(v * 0.55))
    shadow_rgba = Image.new("RGBA", (S, S), mint + (0,))
    shadow_rgba.putalpha(glow_alpha)
    glyph = Image.alpha_composite(shadow_rgba, glyph)

    icon = Image.alpha_composite(bg, glyph)
    master = icon.resize((512, 512), Image.Resampling.LANCZOS)
    master.save(ASSETS / "icon.png")

    sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
    master.save(ASSETS / "icon.ico", format="ICO", sizes=[(n, n) for n in sizes])
    print(f"icon.png {(ASSETS / 'icon.png').stat().st_size} bytes; icon.ico {(ASSETS / 'icon.ico').stat().st_size} bytes")


if __name__ == "__main__":
    main()
