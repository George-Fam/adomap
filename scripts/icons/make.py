"""Builds every adomap icon and logo file from the SVG drawings next to this script.

Usage: python3 make.py [output folder]   (default: the repository)
Needs rsvg-convert, Pillow and the Noto Sans font (banner text).
"""
import io
import re
import struct
import subprocess
import sys
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE.parent.parent

SIXTEEN, SMALL, NORMAL = "icon-16.svg", "icon-small.svg", "icon.svg"

ICO = [(16, SIXTEEN), (20, SIXTEEN), (24, SMALL), (32, SMALL), (40, SMALL),
       (48, NORMAL), (64, NORMAL), (256, NORMAL)]

# type, canvas px, tile px, drawing. Apple's grid puts an 824 px tile in a 1024 px canvas.
# At 16 and 32 points that would shrink the bird too much, so the tile is 7/8 of the canvas there.
# Tile sizes are even so that the edges fall on whole pixels.
ICNS = [("ic12", 64, 56, SMALL), ("ic10", 1024, 824, NORMAL), ("is32", 16, 14, SIXTEEN),
        ("ic07", 128, 104, NORMAL), ("ic13", 256, 206, NORMAL), ("il32", 32, 28, SMALL),
        ("ic11", 32, 28, SMALL), ("ic08", 256, 206, NORMAL), ("ic14", 512, 412, NORMAL),
        ("ic09", 512, 412, NORMAL)]
LEGACY_MASK = {"is32": "s8mk", "il32": "l8mk"}

LOGO_HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-20 -20 2120.4 552">'
LOGO_COLOURS = {"light": ("#1d3a75", "#3566b8"), "dark": ("#f3eee4", "#8db2ee")}
ADO = "M805.19,363.52L757.32,363.52L758.94,337.55Q737.84,370.01 694.43,370.01Q662.37,370.01 643.51,351.55Q624.64,333.09 624.64,303.47Q624.64,268.17 650.40,249.51Q676.17,230.84 723.64,230.84L748.39,230.84L748.39,220.30Q748.39,200.41 739.67,192.71Q730.94,185.00 710.25,185.00Q686.72,185.00 653.45,196.36L640.06,157.81Q680.23,141.99 719.58,141.99Q763.40,141.99 784.30,160.85Q805.19,179.72 805.19,217.05L805.19,303.88L805.19,363.52ZM748.39,305.09L748.39,263.71L729.73,263.71Q682.66,263.71 682.66,298.60Q682.66,312.80 689.76,320.71Q696.86,328.63 710.66,328.63Q735.00,328.63 748.39,305.09ZM1044.58,69.36L1044.58,363.52L993.86,363.52L990.61,337.15Q967.89,370.01 928.94,370.01Q889.18,370.01 868.28,339.38Q847.39,308.75 847.39,256.00Q847.39,222.73 858.14,196.97Q868.89,171.20 888.77,156.59Q908.66,141.99 934.62,141.99Q964.65,141.99 986.96,163.49L986.96,54.76ZM986.96,301.04L986.96,204.88Q978.44,194.73 969.72,189.66Q961.00,184.59 949.63,184.59Q929.75,184.59 918.60,202.04Q907.44,219.48 907.44,256.00Q907.44,294.54 917.38,310.77Q927.32,327.00 945.98,327.00Q958.56,327.00 968.30,320.71Q978.04,314.43 986.96,301.04ZM1294.10,256.00Q1294.10,290.08 1281.73,315.85Q1269.35,341.61 1246.02,355.81Q1222.69,370.01 1191.05,370.01Q1142.76,370.01 1115.38,339.78Q1087.99,309.56 1087.99,256.00Q1087.99,221.92 1100.37,196.15Q1112.74,170.39 1136.07,156.19Q1159.40,141.99 1191.45,141.99Q1239.74,141.99 1266.92,172.22Q1294.10,202.44 1294.10,256.00ZM1148.04,256.00Q1148.04,292.52 1158.79,309.76Q1169.54,327.00 1191.05,327.00Q1212.55,327.00 1223.30,309.76Q1234.06,292.52 1234.06,256.00Q1234.06,219.48 1223.51,202.24Q1212.96,185.00 1191.45,185.00Q1169.54,185.00 1158.79,202.24Q1148.04,219.48 1148.04,256.00Z"
MAP = "M1626.40,206.91L1626.40,363.52L1568.79,363.52L1568.79,216.64Q1568.79,185.00 1547.69,185.00Q1536.33,185.00 1527.81,192.50Q1519.29,200.01 1510.77,215.02L1510.77,363.52L1453.15,363.52L1453.15,216.64Q1453.15,185.00 1432.05,185.00Q1420.69,185.00 1411.97,192.50Q1403.25,200.01 1394.73,215.02L1394.73,363.52L1337.11,363.52L1337.11,148.48L1387.42,148.48L1391.48,175.66Q1416.23,141.99 1453.96,141.99Q1472.22,141.99 1485.61,151.12Q1499.00,160.25 1505.49,177.29Q1518.48,159.84 1533.89,150.91Q1549.31,141.99 1569.60,141.99Q1595.16,141.99 1610.78,159.43Q1626.40,176.88 1626.40,206.91ZM1840.22,363.52L1792.35,363.52L1793.97,337.55Q1772.87,370.01 1729.46,370.01Q1697.41,370.01 1678.54,351.55Q1659.67,333.09 1659.67,303.47Q1659.67,268.17 1685.44,249.51Q1711.20,230.84 1758.67,230.84L1783.42,230.84L1783.42,220.30Q1783.42,200.41 1774.70,192.71Q1765.97,185.00 1745.28,185.00Q1721.75,185.00 1688.48,196.36L1675.09,157.81Q1715.26,141.99 1754.61,141.99Q1798.43,141.99 1819.33,160.85Q1840.22,179.72 1840.22,217.05L1840.22,303.88L1840.22,363.52ZM1783.42,305.09L1783.42,263.71L1764.76,263.71Q1717.69,263.71 1717.69,298.60Q1717.69,312.80 1724.79,320.71Q1731.89,328.63 1745.69,328.63Q1770.03,328.63 1783.42,305.09ZM2080.42,255.59Q2080.42,288.46 2070.28,314.43Q2060.13,340.39 2040.86,355.20Q2021.59,370.01 1995.22,370.01Q1961.95,370.01 1941.66,346.88L1941.66,453.59L1884.04,438.99L1884.04,148.48L1934.76,148.48L1938.01,173.23Q1950.18,157.41 1966.41,149.70Q1982.64,141.99 2000.08,141.99Q2040.66,141.99 2060.54,171.81Q2080.42,201.63 2080.42,255.59ZM2020.37,256.00Q2020.37,217.05 2010.84,200.82Q2001.30,184.59 1982.64,184.59Q1958.70,184.59 1941.66,212.59L1941.66,305.91Q1955.45,327.00 1978.17,327.00Q2020.37,327.00 2020.37,256.00Z"


def draw(drawing, width, height):
    png = subprocess.run(["rsvg-convert", "-w", str(width), "-h", str(height), str(HERE / drawing)],
                         check=True, capture_output=True).stdout
    return Image.open(io.BytesIO(png)).convert("RGBA")


def render(drawing, size, canvas=None):
    tile = draw(drawing, size, size)
    if canvas is None:
        return tile
    image = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    image.paste(tile, ((canvas - size) // 2,) * 2)
    return image


def png_bytes(image):
    buffer = io.BytesIO()
    Image.frombytes("RGBA", image.size, image.tobytes()).save(buffer, "PNG", optimize=True)
    return buffer.getvalue()


def ico_bytes():
    blobs = [(size, png_bytes(render(drawing, size))) for size, drawing in ICO]
    offset = 6 + 16 * len(blobs)
    head, body = struct.pack("<HHH", 0, 1, len(blobs)), b""
    for size, blob in blobs:
        # The format writes 256 as 0.
        head += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 0, 32, len(blob), offset + len(body))
        body += blob
    return head + body


def pack_channel(data):
    """Apple's run-length coding: 0-127 = n+1 literal bytes, 128-255 = the next byte n-125 times."""
    out, literal, i = b"", b"", 0
    while i < len(data):
        run = 1
        while i + run < len(data) and run < 130 and data[i + run] == data[i]:
            run += 1
        if run >= 3:
            if literal:
                out += bytes([len(literal) - 1]) + literal
                literal = b""
            out += bytes([run + 125, data[i]])
            i += run
        else:
            literal += data[i:i + 1]
            i += 1
            if len(literal) == 128:
                out += b"\x7f" + literal
                literal = b""
    return out + (bytes([len(literal) - 1]) + literal if literal else b"")


def icns_bytes():
    body = b""

    def add(kind, data):
        nonlocal body
        body += kind.encode() + struct.pack(">I", len(data) + 8) + data

    for kind, canvas, tile, drawing in ICNS:
        image = render(drawing, tile, canvas)
        if kind in LEGACY_MASK:
            red, green, blue, alpha = image.split()
            add(kind, b"".join(pack_channel(c.tobytes()) for c in (red, green, blue)))
            add(LEGACY_MASK[kind], alpha.tobytes())
        else:
            add(kind, png_bytes(image))
    return b"icns" + struct.pack(">I", len(body) + 8) + body


def logo(colours):
    icon = re.search(r"<svg[^>]*>(.*)</svg>", (HERE / NORMAL).read_text(), re.S)[1].strip()
    letters = "\n".join(f'<path fill="{c}" d="{d}"/>' for c, d in zip(colours, (ADO, MAP)))
    return f"{LOGO_HEAD}\n{icon}\n{letters}\n</svg>\n".encode()


def write(name, data):
    path = OUT / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    print(f"{len(data):7} {name}")


if __name__ == "__main__":
    write("src-tauri/icons/32x32.png", png_bytes(render(SMALL, 32)))
    write("src-tauri/icons/128x128.png", png_bytes(render(NORMAL, 128)))
    write("src-tauri/icons/128x128@2x.png", png_bytes(render(NORMAL, 256)))
    write("src-tauri/icons/icon.png", png_bytes(render(NORMAL, 512)))
    write("src-tauri/icons/icon.ico", ico_bytes())
    write("src-tauri/icons/icon.icns", icns_bytes())
    write("extension/images/icon.png", png_bytes(render(NORMAL, 128)))
    write("extension/images/banner.png", png_bytes(draw("banner.svg", 1920, 480)))
    for name, colours in LOGO_COLOURS.items():
        write(f"docs/images/logo-{name}.svg", logo(colours))
