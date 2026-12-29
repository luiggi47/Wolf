#!/usr/bin/env python3
"""Wolf Monitor's logo, from docs/wolf_monitor/wolf_performance.png (the wolf and WOLF PERFORMANCE, on transparent):

    python3 kit/tools/make_wolf_logo.py

  icon.png     140 x 140, the wolf on black: the app's tile
  logo_img.js  the wolf alone and the full logo as cells for the car's renderer, which has no bitmap drawing: flat cells
               (one colour) and shaded cells (a colour in each corner), found by splitting squares until each is close to
               the picture
"""
import base64, os, struct, zlib
from PIL import Image, ImageDraw

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')
APP = os.path.join(ROOT, 'apps', 'wolf_monitor')
WOLF_W, NAME_X = 457, 505   # in the source: the wolf ends, the name starts
TOL = 16                    # largest colour error of a cell


def source():
    im = Image.open(os.path.join(ROOT, 'docs', 'wolf_monitor', 'wolf_performance.png')).convert('RGBA')
    wolf, name = im.crop((0, 0, WOLF_W, im.height)), im.crop((NAME_X, 0, im.width, im.height))
    return im, wolf.crop(wolf.getchannel('A').point(lambda a: 255 * (a > 60)).getbbox()), name.crop(name.getchannel('A').point(lambda a: 255 * (a > 60)).getbbox())


def fit(im, w, h):
    k = min(w / im.width, h / im.height)
    return im.resize((round(im.width * k), round(im.height * k)), Image.LANCZOS)


def icon(wolf):
    n = 140 * 4
    im = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    ImageDraw.Draw(im).rounded_rectangle((0, 0, n - 1, n - 1), 72, fill=(0, 0, 0, 255))
    a = fit(wolf, n - 72, n - 72)
    im.alpha_composite(a, ((n - a.width) // 2, (n - a.height) // 2))
    im.resize((140, 140), Image.LANCZOS).save(os.path.join(APP, 'icon.png'))


def bar(wolf, name):
    """one line for the strip on top of the pages: the name larger beside the wolf than in the full logo, to be read there"""
    a, b = fit(wolf, 200, 50), fit(name, 380, 50)
    im = Image.new('RGBA', (a.width + 14 + b.width, 50), (255, 255, 255, 0))
    im.paste(a, (0, 0))
    im.paste(b, (a.width + 14, (50 - b.height) // 2))
    return im


def cells(im):
    """-> (w, h, flat, shaded, packed) of a picture"""
    W, H = im.size
    pic = Image.new('RGBA', ((W + 15) // 16 * 16, (H + 15) // 16 * 16), (255, 255, 255, 0))
    pic.paste(im, (0, 0))
    px = pic.load()
    flat, shaded = [], []

    def cell(x, y, w):
        pts = [(i, j, px[i, j]) for j in range(y, y + w) for i in range(x, x + w)]
        if all(p[2][3] < 8 for p in pts):
            return
        avg = tuple(round(sum(p[2][k] for p in pts) / len(pts)) for k in range(4))
        if w == 1 or all(abs(p[2][k] - avg[k]) <= TOL // 2 for p in pts for k in range(4)):
            flat.append((x, y, w, avg))
            return
        e = w - 1
        c = [px[x, y], px[x + e, y], px[x, y + e], px[x + e, y + e]]
        if w >= 4:
            ok = True
            for i, j, p in pts:
                u, v = (i - x) / e, (j - y) / e
                for k in range(4):
                    a = (c[0][k] * (1 - u) + c[1][k] * u) * (1 - v) + (c[2][k] * (1 - u) + c[3][k] * u) * v
                    if abs(a - p[k]) > TOL:
                        ok = False
                        break
                if not ok:
                    break
            if ok:
                shaded.append((x, y, w, c))
                return
        h = w // 2
        for dx, dy in ((0, 0), (h, 0), (0, h), (h, h)):
            cell(x + dx, y + dy, h)

    for y in range(0, pic.height, 16):
        for x in range(0, pic.width, 16):
            cell(x, y, 16)
    # neighbours in a row with the same size and nearly the same colour become one flat cell
    flat.sort(key=lambda c: (c[2], c[1], c[0]))
    runs = []
    for x, y, w, c in flat:
        r = runs[-1] if runs else None
        if r and r[1] == y and r[3] == w and r[0] + r[2] == x and all(abs(a - b) <= 6 for a, b in zip(r[4], c)):
            r[2] += w
        else:
            runs.append([x, y, w, w, c])
    # and runs under each other with the same ends and colour one taller cell
    last, tall = {}, []
    for r in sorted(runs, key=lambda r: (r[1], r[0])):
        x, y, w, h, c = r
        q = last.get((x, w))
        if q and q[1] + q[3] == y and all(abs(a - b) <= 6 for a, b in zip(q[4], c)):
            q[3] += h
        else:
            tall.append(r)
            last[(x, w)] = r
    runs = tall
    out = b''.join(struct.pack('<4H', x, y, w, h) + bytes(c) for x, y, w, h, c in runs)
    out += b''.join(struct.pack('<4H', x, y, w, w) + b''.join(bytes(q) for q in c) for x, y, w, c in shaded)
    return W, H, len(runs), len(shaded), base64.b64encode(zlib.compress(out, 9)).decode()


def main():
    full, wolf, name = source()
    icon(wolf)
    pics = {'wolf': cells(fit(wolf, 400, 280)), 'full': cells(fit(full, 1168, 400)), 'bar': cells(bar(wolf, name))}
    with open(os.path.join(APP, 'logo_img.js'), 'w') as f:
        f.write(JS.replace('@PICS@', ',\n'.join("    %s: picture(%d, %d, %d, %d, '%s')" % ((k,) + v) for k, v in pics.items())))
    for k, v in pics.items():
        print(k, v[0], 'x', v[1], 'flat', v[2], 'shaded', v[3], 'bytes', len(v[4]))


JS = """'use strict';
/**
 * logo_img.js - the Wolf Performance logo, GENERATED by kit/tools/make_wolf_logo.py from
 * docs/wolf_monitor/wolf_performance.png: wolf (the head alone), full (with the name) and bar (both in one line).
 * The renderer draws no bitmaps, so it is cells: NF flat ones, NT with a colour in each corner (two triangles each).
 *   .w .h            its size; draw it at that shape
 *   .draw(cv, width) onto a recorder (inside G.layer: drawn once into a texture)
 *   .soft(cv)        as pixels, for the software renderer
 */
const zlib = require('zlib');
const { OP } = require('./kit/record');

function picture(W, H, NF, NT, DATA) {
let bytes = null;
const load = () => bytes || (bytes = zlib.inflateSync(Buffer.from(DATA, 'base64')));
const TAT = NF * 12;

function draw(cv, width) {
    const b = load(), s = width / W;
    const at = (o) => [b.readUInt16LE(o) * s, b.readUInt16LE(o + 2) * s, b.readUInt16LE(o + 4) * s, b.readUInt16LE(o + 6) * s];
    if (NT && cv._grow) {
        cv._grow(2 + NT * 18);
        const u = cv.u, f = cv.f;
        let n = cv.n;
        u[n++] = OP.TRIS; u[n++] = NT * 2;
        for (let i = 0; i < NT; i++) {
            const o = TAT + i * 24, r = at(o), x0 = r[0], y0 = r[1], x1 = x0 + r[2], y1 = y0 + r[3];
            const c = [8, 12, 16, 20].map((k) => b.readUInt32BE(o + k));
            [[x0, y0, c[0]], [x1, y0, c[1]], [x1, y1, c[3]], [x0, y0, c[0]], [x1, y1, c[3]], [x0, y1, c[2]]]
                .forEach((p) => { f[n++] = p[0]; f[n++] = p[1]; u[n++] = p[2]; });
        }
        cv.n = n;
    }
    for (let i = 0; i < NF; i++) {
        const o = i * 12, r = at(o);
        cv.fillRect(r[0], r[1], r[2], r[3], b.readUInt32BE(o + 8));
    }
    return cv;
}

function soft(cv) {
    const b = load(), PW = (W + 15) >> 4 << 4, PH = (H + 15) >> 4 << 4, P = new Uint8Array(PW * PH * 4);
    const cells = (o, stride, count, colour) => {
        for (let i = 0; i < count; i++, o += stride) {
            const x = b.readUInt16LE(o), y = b.readUInt16LE(o + 2), w = b.readUInt16LE(o + 4), h = b.readUInt16LE(o + 6);
            for (let j = 0; j < h; j++) for (let k = 0; k < w; k++) for (let c = 0; c < 4; c++) P[((y + j) * PW + x + k) * 4 + c] = colour(o + 8, c, w > 1 ? k / (w - 1) : 0, h > 1 ? j / (h - 1) : 0);
        }
    };
    cells(0, 12, NF, (o, c) => b[o + c]);
    cells(TAT, 24, NT, (o, c, u, v) => (b[o + c] * (1 - u) + b[o + 4 + c] * u) * (1 - v) + (b[o + 8 + c] * (1 - u) + b[o + 12 + c] * u) * v);
    // each pixel the mean of the badge's pixels under it
    const w = cv.w, h = cv.h, out = cv.d;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const x0 = Math.floor(x * W / w), x1 = Math.max(x0 + 1, Math.ceil((x + 1) * W / w)), y0 = Math.floor(y * H / h), y1 = Math.max(y0 + 1, Math.ceil((y + 1) * H / h));
        const s = [0, 0, 0, 0];
        let n = 0;
        for (let j = y0; j < Math.min(H, y1); j++) for (let i = x0; i < Math.min(W, x1); i++) { const q = (j * PW + i) * 4, a = P[q + 3]; for (let c = 0; c < 3; c++) s[c] += P[q + c] * a; s[3] += a; n++; }
        const o = (y * w + x) * 4;
        if (s[3]) for (let c = 0; c < 3; c++) out[o + c] = s[c] / s[3];
        out[o + 3] = n ? s[3] / n : 0;
    }
    return cv;
}

return { w: W, h: H, draw, soft };
}

module.exports = {
@PICS@,
};
"""

if __name__ == '__main__':
    main()
