# Draws icon128.png: python3 scripts/make_icon.py icon128.png
import zlib, struct, sys
N, S = 128, 4
W = N * S
def rr(x, y, x0, y0, x1, y1, r):
    # inside rounded rect?
    if x < x0 or x > x1 or y < y0 or y > y1: return False
    cx = min(max(x, x0 + r), x1 - r); cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
NAVY = (15, 118, 110); WHITE = (255, 255, 255); GOLD = (249, 115, 22); LIGHT = (176, 196, 222)
shapes = []
# background tile
shapes.append((lambda x, y: rr(x, y, 4, 4, 124, 124, 22), NAVY))
# week grid: 5 columns x 3 rows of slots, a few filled as "classes"
gx0, gy0, cw, ch, gap = 18, 30, 15, 18, 4
filled = {(0, 0), (2, 0), (1, 1), (3, 1), (0, 2), (2, 2), (4, 0)}
for c in range(5):
    for r in range(3):
        x0 = gx0 + c * (cw + gap); y0 = gy0 + r * (ch + gap)
        col = WHITE if (c, r) in filled else (56, 150, 140)
        shapes.append(((lambda a, b: lambda x, y: rr(x, y, a, b, a + cw, b + ch, 3))(x0, y0), col))
# plus badge, bottom right
bx, by, br = 98, 98, 22
shapes.append((lambda x, y: (x - bx) ** 2 + (y - by) ** 2 <= br * br, GOLD))
shapes.append((lambda x, y: (abs(x - bx) <= 4 and abs(y - by) <= 13) or (abs(y - by) <= 4 and abs(x - bx) <= 13), WHITE))
rows = []
for py in range(N):
    row = bytearray([0])
    for px in range(N):
        acc = [0, 0, 0, 0]
        for sy in range(S):
            for sx in range(S):
                x = px + (sx + .5) / S; y = py + (sy + .5) / S
                col = None
                for f, c in shapes:
                    if f(x, y): col = c
                if col:
                    acc[0] += col[0]; acc[1] += col[1]; acc[2] += col[2]; acc[3] += 1
        n = acc[3]
        if n: row += bytes([acc[0] // n, acc[1] // n, acc[2] // n, 255 * n // (S * S)])
        else: row += bytes(4)
    rows.append(bytes(row))
def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', N, N, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b''.join(rows), 9)) + chunk(b'IEND', b'')
open(sys.argv[1], 'wb').write(png)
