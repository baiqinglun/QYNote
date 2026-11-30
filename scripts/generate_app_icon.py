"""生成 QYNote 应用图标源图（1024x1024 RGBA PNG）。

纯标准库实现（zlib + struct），无需 PIL。
纯色圆角方块 + 简单「笔」形装饰，仅作占位图标用途。
"""
import struct
import zlib
from pathlib import Path

SIZE = 1024
OUT = Path(__file__).resolve().parent.parent / "scripts" / "app-icon.png"

# QYNote 品牌色：靛蓝
BG = (59, 130, 246, 255)        # #3B82F6
FG = (255, 255, 255, 255)       # 白色笔形
CLEAR = (0, 0, 0, 0)


def rounded_alpha(x: int, y: int) -> bool:
    """圆角矩形判断（半径 160）。"""
    r = 160
    cx = min(max(x, r), SIZE - r)
    cy = min(max(y, r), SIZE - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def pen_alpha(x: int, y: int) -> bool:
    """对角「笔」形：一条粗斜线 + 笔尖三角。"""
    # 斜杆：围绕对角线的粗带
    d = (x - y) * 2 / SIZE  # -1..1
    if 0.15 < d < 0.45 and 200 < x < 860 and 140 < y < 800:
        return True
    # 笔尖：右下三角
    if 700 <= x <= 880 and 700 <= y <= 880 and (x - 700) + (y - 700) <= 180:
        return True
    return False


def build_rows():
    rows = bytearray()
    for y in range(SIZE):
        rows.append(0)  # filter type 0
        for x in range(SIZE):
            if not rounded_alpha(x, y):
                rows += bytes(CLEAR)
            elif pen_alpha(x, y):
                rows += bytes(FG)
            else:
                rows += bytes(BG)
    return bytes(rows)


def chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def main() -> None:
    ihdr = struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0)  # 8bit RGBA
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(build_rows(), 9))
        + chunk(b"IEND", b"")
    )
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(png)
    print(f"written: {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
