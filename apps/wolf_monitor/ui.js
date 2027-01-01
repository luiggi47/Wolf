'use strict';
/**
 * ui.js - Wolf Monitor's seven pages, drawn from a view main.js makes (nothing here talks to the car).
 *
 * Every page has the strip on top: the alarm (red, flashing until acknowledged), else a value close to its limit
 * (amber), else what is being watched. A flashing alarm also reddens the whole page (setting "flash").
 */
const LOGO = require('./logo_img');
const IMG = require('./muffler_img');
const { Canvas } = require('./kit/canvas');

const W = 1600, H = 520, L = 24, R = 1576;
const RED = '#e3141c', GO = '#2fd27a', FLASH_MS = 360;         // on / off 360 ms: 1.4 flashes a second
const TABS = ['Monitor', 'Warm-up', 'Tyres', 'Exhaust', 'Tune', 'xDrive', 'Faults'];
const STRIP_H = 52;
const flashOn = () => Math.floor(Date.now() / FLASH_MS) % 2 === 0;

/** A cached picture: a layer for the renderer, pixels for the software one. */
function picture(cv, G, key, w, h, draw, soft) {
    const pic = G.layer(key, w, h, draw, cv.textScale);
    if (pic && !pic.wolfSoft) {
        let px = null;
        Object.defineProperty(pic, 'soft', { configurable: true, enumerable: true, get() { if (!px) px = soft(new Canvas(pic.w, pic.h)); return px; }, set(s) { px = s; } });
        pic.wolfSoft = true;
    }
    return pic;
}
const fit = (cv, s, size, w, opt) => {
    s = String(s);
    if (cv.textWidth(s, size, opt) <= w) return s;
    while (s.length > 1 && cv.textWidth(s + '...', size, opt) > w) s = s.slice(0, -1);
    return s.trim() + '...';
};

function draw(cv, G, t, v, act) {
    cv.clear(t.bg);
    G.frame(cv, t, TABS, v.tab, [v.demo && { text: 'DEMO', color: t.warn }, v.tab === 3 && v.flap.simulated && { text: 'SIM', color: t.warn },
        (v.xdrive.mode === 'RWD' || v.xdrive.mode === 'REQUESTED') && { text: 'RWD', color: t.crit }]);
    if (v.splash) return splash(cv, G, v, act);
    const B = G.pageBottom(cv), top = G.TOP + STRIP_H + 10, on = v.flashing && flashOn();
    if (on && v.flashScreen) {
        cv.fillRect(0, G.TOP - 6, W, B - G.TOP + 14, G.withAlpha(RED, 0.3));
        cv.strokeRoundRect(6, G.TOP - 2, W - 12, B - G.TOP + 6, 8, 8, RED);
    }
    strip(cv, G, t, v, act, on);
    if (v.eth) ethanolCheck(cv, G, t, v.eth, act, top, B);
    else if (v.tab === 0) monitor(cv, G, t, v, act, top, B, on);
    else if (v.tab === 1) warmup(cv, G, t, v, top, B, on);
    else if (v.tab === 2) tyres(cv, G, t, v, top, B, on);
    else if (v.tab === 3) exhaust(cv, G, t, v, act, top, B);
    else if (v.tab === 4) tuning(cv, G, t, v, act, top, B);
    else if (v.tab === 5) xdrive(cv, G, t, v, act, top, B);
    else faults(cv, G, t, v, act, top, B);
    return cv;
}

/** The full logo as the app opens; a touch ends it. */
function splash(cv, G, v, act) {
    const w = LOGO.full.w / (cv.textScale || 1), h = LOGO.full.h / (cv.textScale || 1), B = G.pageBottom(cv);
    if (v.splash === 'logo') cv.blit(picture(cv, G, 'wolf_performance', w, h, (c) => LOGO.full.draw(c, w), LOGO.full.soft), Math.round((W - w) / 2), Math.round(G.TOP + (B - G.TOP - h) / 2));
    if (cv.own) cv.target(0, G.TOP, W, B - G.TOP, act.splashDone, 'splash', 0);
    return cv;
}

/* ---------------------------------------------------------------- the strip -- */
function strip(cv, G, t, v, act, on) {
    const y = G.TOP + 2, s = v.strip, w = R - L;
    const c = s.kind === 'alarm' ? RED : s.kind === 'warn' || s.kind === 'missed' || s.kind === 'gap' ? t.warn : s.kind === 'ok' ? GO : t.dim;
    if (s.kind === 'alarm') {
        cv.roundRect(L, y, w, STRIP_H, 6, on || !v.flashing ? RED : '#5a0a0e');
        cv.strokeRoundRect(L, y, w, STRIP_H, 6, 2, '#ff6a6e');
    } else {
        cv.roundRect(L, y, w, STRIP_H, 6, G.withAlpha(c, s.kind === 'warn' ? 0.22 : 0.1));
        cv.roundRect(L, y, 6, STRIP_H, 3, c);
    }
    const strong = s.kind === 'alarm' || s.kind === 'warn', action = s.kind === 'alarm' ? (v.flashing ? 'Acknowledge' : null) : s.kind === 'missed' ? 'OK' : null;
    const size = s.kind === 'alarm' ? 30 : 24, opt = { font: strong ? 'bold' : 'label' };
    // the logo at the end; a warning, or a list of what is not watched, has the strip to itself
    const k = cv.textScale || 1, logo = s.kind === 'ok' || s.kind === 'idle' ? LOGO.bar.w / k + 36 : 0;
    if (logo) cv.blit(picture(cv, G, 'wolf_bar', LOGO.bar.w / k, LOGO.bar.h / k, (c) => LOGO.bar.draw(c, LOGO.bar.w / k), LOGO.bar.soft), Math.round(R - 18 - LOGO.bar.w / k), Math.round(y + (STRIP_H - LOGO.bar.h / k) / 2));
    const rw = logo + (action && cv.own ? 210 : s.right ? cv.textWidth(s.right, 22) + 30 : 0);
    cv.text(fit(cv, s.text, size, w - 44 - rw, opt), L + 24, y + STRIP_H / 2 + size * 0.36, size, s.kind === 'alarm' ? '#ffffff' : strong ? c : t.text, opt);
    if (action && cv.own) {
        const bx = R - 200;
        if (s.kind === 'alarm') {
            cv.roundRect(bx, y + 7, 192, STRIP_H - 14, 6, '#ffffff');
            cv.text(action, bx + 96, y + 34, 22, '#8a0208', { align: 'center', font: 'bold' });
            cv.target(L, y, w, STRIP_H, act.ack, 'ack', 6);
        } else G.button(cv, t, bx, y + 7, 192, STRIP_H - 14, action, act.ack, { key: 'ack' });
    } else if (s.right) cv.text(s.right, R - 18 - logo, y + 34, 22, strong ? '#ffffff' : t.dim, { align: 'right', font: 'label' });
}

/* -------------------------------------------------------------- the monitor -- */
const colour = (t, level) => (level === 'alarm' ? RED : level === 'warn' ? t.warn : level === 'ok' ? GO : t.dim);

function monitor(cv, G, t, v, act, top, B, on) {
    const pw = 390, boost = v.values.boost, oil = v.values.oilPress;
    dial(cv, G, t, L, top, pw, B - top, boost, on);
    dial(cv, G, t, 684, top, pw, B - top, oil, on);
    // the wolf between them, a pixel of it on a pixel of the screen (no seams between its cells), the engine speed under it
    const cx = (L + pw + 684) / 2, lw = LOGO.wolf.w / (cv.textScale || 1), size = LOGO.wolf.h / (cv.textScale || 1), ly = Math.round(top + (B - top - size - 102) / 2);
    const pic = picture(cv, G, 'wolf_head', lw, size, (c) => LOGO.wolf.draw(c, lw), LOGO.wolf.soft);
    if (v.worst === 'alarm') G.halo(cv, cx - size / 2 + 4, ly + 4, size - 8, size - 8, size / 2, RED, on ? 0.9 : 0.4, 26);
    cv.blit(pic, Math.round(cx - lw / 2), ly);
    cv.text(v.rpm === null ? '--' : G.fmt(v.rpm).replace(/\B(?=(\d{3})+$)/, ','), cx, ly + size + 58, 46, v.rpm === null ? t.dim : t.text, { align: 'center', font: 'num' });
    cv.text('rpm', cx, ly + size + 86, 22, t.dim, { align: 'center', font: 'label' });
    // the five others, one under the other
    const x = 1094, gap = 8, keys = ['iat', 'trans', 'coolant', 'oilTemp', 'ethanol'], h = (B - top - gap * (keys.length - 1)) / keys.length;
    keys.forEach((k, i) => row(cv, G, t, x, top + i * (h + gap), R - x, h, v.values[k], on));
    if (cv.own) cv.target(x, top + 4 * (h + gap), R - x, h, act.ethanol, 'ethanol', 6);
}

/** For a photo: what the ethanol search asked and got, and the tune's 1 KB. Green: fits the value set; amber: it changed. */
function ethanolCheck(cv, G, t, e, act, top, B) {
    cv.roundRect(L, top, R - L, B - top, 6, G.withAlpha('#b4bccc', 0.08));
    cv.text(e.title, L + 14, top + 25, 22, t.text, { font: 'bold' });
    if (cv.own) G.button(cv, t, R - 130, top + 6, 122, 44, 'Back', act.ethanol, { key: 'ethback' });
    e.lines.forEach((s, i) => cv.text(fit(cv, s, 19, R - L - (i ? 28 : 170), { literal: true }), L + 14, top + 48 + i * 23, 19, t.text, { literal: true }));
    if (!e.bytes) { cv.text(e.wait, L + 14, top + 130, 26, t.warn, { font: 'label' }); return; }
    const y0 = top + 82, rows = 16, n = e.bytes.length / rows, dy = (B - y0 - 6) / rows, x0 = L + 66, dx = (R - x0 - 8) / n;
    for (let r = 0; r < rows; r++) {
        const y = y0 + (r + 0.78) * dy;
        cv.text((r * n).toString(16).toUpperCase(), x0 - 12, y, 17, t.dim, { align: 'right', literal: true });
        for (let i = 0; i < n; i++) {
            const at = r * n + i, b = e.bytes[at], hit = e.hits[at], x = x0 + i * dx;
            if (hit) cv.fillRect(x - 1, y - 15, dx - 1, 19, G.withAlpha(GO, 0.35));
            if (!b && !hit) cv.fillRect(x + 8, y - 6, 3, 3, t.dim);
            else cv.text((b < 16 ? '0' : '') + b.toString(16).toUpperCase(), x, y, 17, e.moved[at] ? t.warn : t.text, { literal: true });
        }
    }
}

function dial(cv, G, t, x, y, w, h, d, on) {
    const p = G.panel(cv, t, x, y, w, h - (cv.extra || 0), d.name)          /* (it adds the extra room itself) */, hot = d.level === 'alarm';
    if (hot) { cv.fillRect(x, p.y + 5, w, p.h - 5, G.withAlpha(RED, on ? 0.75 : 0.22)); cv.text(d.name, x + 18, y + 42, 26, '#ffffff', { font: 'bold' }); }
    const r = 140, cx = x + w / 2, cy = p.y + (p.h - 330) / 2 + 188;
    G.radial(cv, t, cx, cy, r, {
        value: d.v, min: 0, max: d.max, ticks: d.ticks, majorEvery: 2, tickDecimals: d.tickDecimals, decimals: d.decimals, unit: d.unit,
        zones: d.zones, hot: false, color: hot ? '#ffffff' : d.color ? d.color : d.level === 'warn' ? t.warn : d.key === 'boost' ? t.cold : t.text,
    });
    const sub = d.sub;
    cv.text(fit(cv, sub, 21, w - 30), cx, cy + 118, 21, hot ? '#ffffff' : d.level === 'nodata' || d.doubt ? t.warn : t.text, { align: 'center', font: 'label' });
    if (d.peak) cv.text(d.peak, cx, cy + 146, 21, hot ? '#ffffff' : t.dim, { align: 'center', font: 'label' });
}

function row(cv, G, t, x, y, w, h, d, on) {
    const hot = d.level === 'alarm', c = colour(t, d.level);
    cv.roundRect(x, y, w, h, 6, hot ? (on ? RED : '#5a0a0e') : d.level === 'warn' ? G.withAlpha(t.warn, 0.16) : G.withAlpha('#b4bccc', 0.08));
    cv.roundRect(x, y, 6, h, 3, hot ? '#ffffff' : c);
    const m = y + h / 2, fg = hot ? '#ffffff' : d.level === 'warn' ? t.warn : d.v === null ? t.dim : t.text;
    cv.text(d.name, x + 24, m - 4, 26, hot ? '#ffffff' : t.text, { font: 'bold' });
    cv.text(fit(cv, d.sub, 20, w - 24 - 170), x + 24, m + 22, 20, hot ? '#ffffff' : d.level === 'nodata' ? t.warn : t.dim, { font: 'label' });
    cv.text(d.unit, x + w - 18, m + 17, 24, hot ? '#ffffff' : t.dim, { align: 'right', font: 'label' });
    cv.text(G.fmt(d.v, d.decimals), x + w - 60, m + 18, 50, fg, { align: 'right', font: 'num' });
}

/* -------------------------------------------------------------- the warm-up -- */
function warmup(cv, G, t, v, top, B, on) {
    const w = v.warm, dw = 376, gap = 14, x = L + 3 * (dw + gap), pw = R - x;
    w.dials.forEach((d, i) => dial(cv, G, t, L + i * (dw + gap), top, dw, B - top, Object.assign(d, { color: d.level === 'warn' ? t.warn : d.state === 'ready' ? GO : t.cold }), on));
    const p = G.panel(cv, t, x, top, pw, B - (cv.extra || 0) - top, 'Ready to push?'), cx = x + pw / 2;
    const c = w.kind === 'ready' ? GO : w.kind === 'cold' ? t.cold : t.warn, cy = p.y + 130;
    cv.text(w.kind === 'ready' ? 'Ready' : w.kind === 'cold' ? 'Not yet' : 'Not known', cx, cy, 58, c, { align: 'center', font: 'bold' });
    cv.text(fit(cv, w.kind === 'ready' ? 'Everything is warm' : w.kind === 'cold' ? (w.eta ? 'All warm in ' + w.eta : 'Still cold') : 'No data: ' + w.missing.join(', '), 22, pw - 30), cx, cy + 40, 22, t.text, { align: 'center', font: 'label' });
    const y = p.y + p.h - 128;
    cv.fillRect(x + 18, y - 42, pw - 36, 1, G.withAlpha(t.tick, 0.4));
    cv.text(w.oilCold ? 'Stay below' : 'Engine speed', cx, y - 8, 22, t.dim, { align: 'center', font: 'label' });
    const rpm = w.oilCold ? w.cap : w.rpm;
    cv.text(rpm === null ? '--' : String(rpm).replace(/\B(?=(\d{3})+$)/, ',') + ' rpm', cx, y + 42, 46, w.over ? RED : t.text, { align: 'center', font: 'num' });
    cv.text(w.over ? 'Too high for cold oil' : w.oilCold ? 'until the oil is warm' : ' ', cx, y + 78, 22, w.over ? RED : t.dim, { align: 'center', font: 'label' });
}

/* ---------------------------------------------------------------- the tyres -- */
function tyres(cv, G, t, v, top, B, on) {
    const gap = 14, w = 590, h = (B - top - gap) / 2, cx = (L + R) / 2;
    v.tyres.forEach((d, i) => {
        const right = i % 2 === 1, x = right ? R - w : L, y = top + (i >> 1) * (h + gap), hot = d.level === 'alarm', m = y + h / 2;
        const c = colour(t, d.level), fg = (l, val) => (hot ? '#ffffff' : l === 'warn' ? t.warn : val === '--' ? t.dim : t.text);
        cv.roundRect(x, y, w, h, 6, hot ? (on ? RED : '#5a0a0e') : d.level === 'warn' ? G.withAlpha(t.warn, 0.16) : G.withAlpha('#b4bccc', 0.08));
        cv.roundRect(right ? x + w - 6 : x, y, 6, h, 3, hot ? '#ffffff' : c);
        cv.text(d.name, x + 28, y + 42, 26, hot ? '#ffffff' : t.text, { font: 'bold' });
        const big = (s, u, bx, col) => { cv.text(s, bx, m + 34, 76, col, { font: 'num' }); cv.text(u, bx + cv.textWidth(s, 76, { font: 'num' }) + 12, m + 34, 28, hot ? '#ffffff' : t.dim, { font: 'label' }); };
        big(d.pressure, d.pUnit, x + 28, fg(d.pLevel, d.pressure));
        big(d.temp, d.tUnit, x + 330, fg(d.tLevel, d.temp));
        cv.text(d.sub + (d.under ? ' - low' : ''), x + 28, y + h - 24, 22, hot ? '#ffffff' : d.under ? t.warn : t.dim, { font: 'label' });
    });
    // the car from above between them
    const bw = 170, bh = Math.min(B - top - 24, 400), y = top + (B - top - bh) / 2, line = G.withAlpha('#ffffff', 0.4), th = bh * 0.2;
    [0, 1, 2, 3].forEach((i) => {
        const l = v.tyres[i].level, tx = i % 2 ? cx + bw / 2 - 8 : cx - bw / 2 - 24, ty = y + bh * (i < 2 ? 0.13 : 0.67);
        cv.roundRect(tx, ty, 32, th, 9, l === 'alarm' ? (on ? RED : '#7a0a10') : colour(t, l));
    });
    cv.roundRect(cx - bw / 2, y, bw, bh, 52, '#15181e');
    cv.strokeRoundRect(cx - bw / 2, y, bw, bh, 52, 3, line);
    cv.quad([[cx - 58, y + bh * 0.36], [cx + 58, y + bh * 0.36], [cx + 48, y + bh * 0.46], [cx - 48, y + bh * 0.46]], G.withAlpha('#81c4ff', 0.25));
    cv.quad([[cx - 46, y + bh * 0.78], [cx + 46, y + bh * 0.78], [cx + 56, y + bh * 0.85], [cx - 56, y + bh * 0.85]], G.withAlpha('#81c4ff', 0.18));
    cv.strokeRoundRect(cx - 50, y + bh * 0.46, 100, bh * 0.32, 10, 2, G.withAlpha('#ffffff', 0.2));
}

/* -------------------------------------------------------------- the exhaust -- */
function exhaust(cv, G, t, v, act, top, B) {
    const f = v.flap, lw = 1010, p = G.panel(cv, t, L, top, lw, B - (cv.extra || 0) - top, 'Exhaust valve');
    const ix = L + 5, iy = Math.round(p.y + 60 + Math.max(0, (p.h - 60 - IMG.LH) / 2));
    cv.blit(picture(cv, G, 'wolf_muffler', IMG.LW, IMG.LH, (c) => IMG.draw(c), IMG.soft), ix, iy);
    const A = IMG.BORES.right, Q = IMG.BORES.left, ts = Date.now() / 1000;
    plate(cv, ix + A.c[0], iy + A.c[1], A.a, A.b, A.rot, f.angle, G);
    smoke(cv, G, ix + Q.c[0], iy + Q.c[1], -1, 1, ts, 0);
    smoke(cv, G, ix + A.c[0], iy + A.c[1], 1, f.angle, ts, 0.37);

    const x = L + lw + 20, w = R - x, q = G.panel(cv, t, x, top, w, B - (cv.extra || 0) - top, 'Control');
    cv.text(f.word, x + 18, q.y + 104, 52, f.word === 'Open' ? t.cold : f.word === 'Closed' ? t.crit : t.text, { font: 'bold' });
    // what is known of it: asked, taken by the car, read back
    const line = (s, i, c) => cv.text(fit(cv, s, 21, w - 36), x + 18, q.y + 140 + i * 29, 21, c || t.dim, { font: 'label' });
    line(f.status, 0, f.bad ? t.crit : f.simulated ? t.warn : t.text);
    line('Platform: ' + f.platform, 1);
    if (f.note) line(f.note, 2, f.noteWarn ? t.warn : t.dim);
    if (v.wheel) line(v.wheel.text, f.note ? 3 : 2, v.wheel.warn ? t.warn : t.dim);
    if (!cv.own) return;
    const gap = 14, bw = (w - 36 - gap) / 2, bh = 58, by = q.y + q.h - G.MARGIN - bh * 2 - gap;
    [['OPEN', 'Open', act.open], ['CLOSED', 'Close', act.close], ['OEM', 'OEM', act.oem], ['DRIVE', 'Drive mode', act.drive]].forEach((b, i) => {
        const o = { key: 'flap' + b[0], busy: f.busy && b[0] !== 'OEM' };
        if (b[0] === f.selected) Object.assign(o, { color: t.crit, primary: true });
        G.button(cv, t, x + 18 + (i % 2) * (bw + gap), by + (i >> 1) * (bh + gap), bw, bh, b[1], b[2], o);
    });
}

// the butterfly and the smoke, as Engine Config draws them (apps/live_adjustments/ui.js)
function plate(cv, cx, cy, a, b, rot, open, G) {
    const ws = Math.max(0.07, Math.cos(open * Math.PI / 2)), cr = Math.cos(rot * Math.PI / 180), sr = Math.sin(rot * Math.PI / 180);
    const P = (u, w) => [cx + u * cr - w * sr, cy + u * sr + w * cr], N = 24, ea = a * 0.94 * ws, eb = b * 0.94;
    const ell = (sa, sb, ox, oy, c) => {
        for (let i = 0; i < N; i++) {
            const k = [0, 1.5, 3].map((j) => (i * 2 + j) * Math.PI / N);
            cv.quad([P(ox, oy)].concat(k.map((q) => P(ox + Math.cos(q) * sa, oy + Math.sin(q) * sb))), c);
        }
    };
    ell(ea, eb, 0, 0, '#8e959e');
    ell(ea * 0.55, eb * 0.45, -ea * 0.18, -eb * 0.32, '#a7acb3');
    const s0 = P(0, -b * 0.97), s1 = P(0, b * 0.97), c0 = P(0, 0);
    cv.line(s0[0], s0[1], s1[0], s1[1], 2.5, G.withAlpha('#20242b', 0.9));
    cv.circle(c0[0], c0[1], 3.2, '#1a1e24');
}
function smoke(cv, G, ox, oy, dir, amt, ts, seed) {
    if (amt < 0.04) return;
    for (let i = 0; i < 10; i++) {
        const p = ((ts / 2.4 + i / 10 + seed) % 1 + 1) % 1, r = 6 + p * 16, al = amt * 0.42 * (1 - p) * Math.min(1, p * 5);
        const x = ox + dir * (8 + p * 24) + Math.sin(ts * 1.7 + i * 1.3) * 4 * p, y = oy + 8 - p * 120;       // (up: the panel ends beside the pipe)
        if (al < 0.004) continue;
        cv.circle(x, y, r, G.withAlpha('#d8dce2', al * 0.45));
        cv.circle(x - r * 0.12, y - r * 0.1, r * 0.66, G.withAlpha('#e6e9ee', al * 0.55));
    }
}

/* ------------------------------------------------- the engine map, Max Cooling -- */
const noteColour = (t, type) => (type === 'warn' ? t.warn : type === 'go' ? GO : t.dim);
const buttons = (cv, G, t, x, w, y, h, list, busy) => {
    const gap = 16, bw = (w - gap * (list.length - 1)) / list.length;
    list.forEach((b, i) => G.button(cv, t, x + i * (bw + gap), y, bw, h, b[0], b[1], Object.assign({ key: b[3], busy }, b[2] ? { color: t.crit, primary: true } : {})));
};

function tuning(cv, G, t, v, act, top, B) {
    const m = v.tune, lw = 920, ex = cv.extra || 0, bh = 64;
    const p = G.panel(cv, t, L, top, lw, B - ex - top, 'Engine map'), cx = L + lw / 2;
    const q = G.panel(cv, t, L + lw + 20, top, R - L - lw - 20, B - ex - top, 'Max Cooling'), qx = q.x + q.w / 2;
    const by = p.y + p.h - G.MARGIN - bh, note = v.locked ? { note: v.locked, noteType: 'warn' } : m;
    const say = (x, w) => { if (note.note) cv.text(fit(cv, note.note, 22, w - 40), x, by - 24, 22, noteColour(t, note.noteType), { align: 'center', font: 'label' }); };
    if (!m.features.map) {
        cv.text('Choose MHD or bootmod3', cx, p.y + p.h / 2, 34, t.text, { align: 'center', font: 'bold' });
        cv.text('Settings, Tuning platform. Nothing is sent until then', cx, p.y + p.h / 2 + 38, 22, t.dim, { align: 'center', font: 'label' });
    } else if (m.pin) keypad(cv, G, t, m.pin, act, p, cx, lw);
    else {
        const cy = p.y + 44 + (by - 50 - p.y - 44) / 2, info = m.info || {};
        cv.text(m.map ? 'Map ' + m.map : 'Map --', cx, cy + 16, 100, m.map ? t.text : t.dim, { align: 'center', font: 'bold' });
        cv.text(!m.map ? 'Active map not known' : m.mapConfirmed ? 'Active, read from the engine unit' : 'Accepted by the engine unit', cx, cy + 54, 22, t.dim, { align: 'center', font: 'label' });
        const cur = info.maps && m.map && info.maps[m.map - 1], more = cur ? cur.fuel + ' · ' + cur.power + ' %' : info.name || (m.tuner === 'mhd' ? 'The engine light may flash while the map changes' : '');
        if (more) cv.text(fit(cv, more, 21, lw - 40, { literal: true }), cx, cy + 86, 21, t.dim, { align: 'center', font: 'label', literal: true });
        if (m.asked === 'map' || v.locked) say(cx, lw);
        buttons(cv, G, t, L + 18, lw - 36, by, bh, [1, 2, 3, 4].map((n) => ['Map ' + n, act.map(n), m.map === n, 'map' + n]), m.busy || !!v.locked);
    }
    if (!m.features.cooling) {
        cv.text(m.tuner === 'bm3' ? 'Not offered by bootmod3' : 'Needs MHD', qx, q.y + q.h / 2, 34, t.text, { align: 'center', font: 'bold' });
        cv.text('It is a function of the MHD tune', qx, q.y + q.h / 2 + 38, 22, t.dim, { align: 'center', font: 'label' });
        return;
    }
    const on = m.cooling === 'ON', c = on ? t.cold : t.dim, r = Math.min(78, (by - q.y - 190) / 2), fy = q.y + 58 + r;
    fan(cv, G, t, qx, fy, r, c, on);
    cv.text(m.cooling === null ? 'Not known' : on ? 'On' : 'Off', qx, fy + r + 48, 42, on ? t.cold : t.text, { align: 'center', font: 'bold' });
    const run = m.rpm !== null && m.rpm > m.minCoolingRpm;
    if (m.asked === 'cooling' && note.note) say(qx, q.w);
    else cv.text(m.cooling === null ? (run ? 'Ready' : 'On needs the engine running') : 'Last accepted, not read back', qx, by - 24, 22, t.dim, { align: 'center', font: 'label' });
    buttons(cv, G, t, q.x + 18, q.w - 36, by, bh, [['On', act.cooling(true), on, 'coolOn'], ['Off', act.cooling(false), m.cooling === 'OFF', 'coolOff']], m.busy || !!v.locked);
}

/** The map behind its PIN (pin.js): what to do, a dot a digit, the message, the keys. */
function keypad(cv, G, t, k, act, p, cx, lw) {
    const bh = 60, gap = 14, y1 = p.y + p.h - G.MARGIN - bh, y0 = y1 - bh - gap, cy = p.y + 44 + (y0 - p.y - 44) / 2 - 30;
    cv.text(k.title, cx, cy, 34, t.text, { align: 'center', font: 'bold' });
    for (let i = 0; i < k.len; i++) {
        const x = cx + (i - (k.len - 1) / 2) * 44;
        if (i < k.digits) cv.circle(x, cy + 40, 11, t.text); else cv.strokeRoundRect(x - 11, cy + 29, 22, 22, 11, 2, G.withAlpha('#ffffff', 0.45));
    }
    const msg = cv.own ? k.msg : 'Enter the PIN on the touchscreen';
    if (msg) cv.text(msg, cx, cy + 86, 22, k.warn ? t.warn : t.dim, { align: 'center', font: 'label' });
    const keys = (list, y) => buttons(cv, G, t, L + 18, lw - 36, y, bh, list.map((n) => [n === 'del' ? 'Delete' : String(n), n === 'del' ? act.pinBack : act.pinDigit(n), false, 'pin' + n]), k.wait > 0);
    keys([1, 2, 3, 4, 5], y0);
    keys([6, 7, 8, 9, 0, 'del'], y1);
}

function fan(cv, G, t, cx, cy, r, c, on) {
    const turn = on ? Date.now() / 260 : 0.3;
    cv.circle(cx, cy, r + 8, G.withAlpha('#ffffff', 0.1));
    cv.circle(cx, cy, r + 3, '#101216');
    for (let i = 0; i < 6; i++) {
        const a = turn + i * Math.PI / 3, b = a + 0.35, P = (q, k) => [cx + Math.cos(q) * r * k, cy + Math.sin(q) * r * k];
        const p0 = P(a, 0.2), p1 = P(a, 0.55), p2 = P(b, 0.88);
        cv.line(p0[0], p0[1], p1[0], p1[1], 13, c);
        cv.line(p1[0], p1[1], p2[0], p2[1], 10, c);
    }
    cv.circle(cx, cy, r * 0.2, '#1a1e24');
    cv.circle(cx, cy, r * 0.1, c);
}

/* ---------------------------------------------------------------- the xDrive -- */
function xdrive(cv, G, t, v, act, top, B) {
    const x = v.xdrive, lw = 1010, ex = cv.extra || 0, bh = 64;
    const p = G.panel(cv, t, L, top, lw, B - ex - top, 'xDrive (experimental)'), cx = L + lw / 2;
    const q = G.panel(cv, t, L + lw + 20, top, R - L - lw - 20, B - ex - top, 'Needed to switch');
    const by = p.y + p.h - G.MARGIN - bh;
    if (!x.enabled) {
        cv.text('xDrive control is off', cx, p.y + p.h / 2, 34, t.text, { align: 'center', font: 'bold' });
        cv.text('Switch it on in Settings. Nothing is read or sent until then', cx, p.y + p.h / 2 + 38, 22, t.dim, { align: 'center', font: 'label' });
    } else {
        const cy = p.y + 44 + (by - 50 - p.y - 44) / 2, rwd = x.mode === 'RWD', asked = x.mode === 'REQUESTED';
        cv.text(rwd ? 'Rear-wheel drive' : x.mode === 'AWD' ? 'All-wheel drive' : asked ? 'Rear-wheel drive asked' : 'Not known', cx, cy, 64, rwd ? t.crit : asked ? t.warn : x.mode === 'AWD' ? t.text : t.dim, { align: 'center', font: 'bold' });
        const from = x.modeFrom === 'lmv' ? 'Read from the transfer case' : 'Read from the stability control';
        const sub = x.supported === false ? 'Not offered by this car' : rwd || x.mode === 'AWD' ? from
            : asked ? (x.path === 'vip' ? 'Accepted, not confirmed: watch the front axle torque' : 'Accepted: start the engine without switching the ignition off') : 'Waiting for the car to report it';
        cv.text(sub, cx, cy + 38, 22, t.dim, { align: 'center', font: 'label' });
        const nm = (n) => n.toFixed(0) + ' Nm';
        cv.text(x.torque ? 'Front axle ' + nm(x.torque.actual) + ', requested ' + nm(x.torque.requested) : 'Front axle torque shows with the engine running', cx, cy + 72, 22, x.torque ? t.text : t.dim, { align: 'center', font: 'label' });
        const note = v.locked ? { note: v.locked, noteType: 'warn' } : x.note ? x : { note: x.onAvailable ? 'xDrive on brings it back, or an ignition cycle' : 'All-wheel drive returns after an ignition cycle', noteType: 'dim' };
        cv.text(fit(cv, note.note, 22, lw - 40), cx, by - 24, 22, noteColour(t, note.noteType), { align: 'center', font: 'label' });
        const list = [[x.confirmWhat === 'off' ? 'Yes, xDrive off' : 'xDrive off', act.xdriveOff, x.confirmWhat === 'off', 'xOff']];
        if (x.onAvailable) list.push([x.confirmWhat === 'on' ? 'Yes, xDrive on' : 'xDrive on', act.xdriveOn, x.confirmWhat === 'on', 'xOn']);
        buttons(cv, G, t, L + 18, lw - 36, by, bh, list, x.busy || !!v.locked);
    }
    x.checks.forEach((c, i) => {
        const y = q.y + 88 + i * 42;
        cv.circle(q.x + 30, y - 8, 9, c.ok === true ? GO : c.ok === false ? RED : G.withAlpha('#ffffff', 0.35));
        cv.text(c.label + (c.ok === null ? ' (check yourself)' : ''), q.x + 52, y, 24, c.ok === true ? t.text : t.dim, { font: 'label' });
    });
    if (x.enabled && x.wheel) cv.text(fit(cv, x.wheel.text, 21, q.w - 36), q.x + 20, q.y + q.h - 56, 21, x.wheel.warn ? t.warn : t.dim, { font: 'label' });
    if (x.enabled) cv.text(x.index ? (x.unit || 'Unit') + ' ' + x.index + (x.tested ? ', tested variant' : ', untested variant') : 'Stability control not identified', q.x + 20, q.y + q.h - 24, 21, x.tested ? t.dim : t.warn, { font: 'label' });
}

/* --------------------------------------------------------------- the faults -- */
const ROW = 50;
function faults(cv, G, t, v, act, top, B) {
    const f = v.faults, p = G.panel(cv, t, L, top, R - L, B - (cv.extra || 0) - top, 'Fault reader');
    let bx = L + 18 + cv.textWidth('Fault reader', 26, { font: 'bold' }) + 28;
    if (f.detail) bx += G.button(cv, t, bx, p.y + 14, 0, 42, 'Back', act.back, { key: 'back' }) + 12;
    else {
        bx += G.button(cv, t, bx, p.y + 14, 0, 42, f.phase === 'scanning' ? 'Scanning...' : 'Scan', act.scan, { key: 'scan', busy: f.busy }) + 12;
        bx += G.button(cv, t, bx, p.y + 14, 0, 42, f.armed ? 'Yes, clear' : 'Clear all', act.clear, { key: 'clear', busy: f.busy || !f.rows.length, color: f.armed ? t.crit : null }) + 12;
    }
    cv.text(fit(cv, f.msg, 22, R - 20 - bx - 20), R - 20, p.y + 43, 22, f.bad ? t.crit : t.dim, { align: 'right', font: 'label' });
    const y0 = p.y + 72, end = p.y + p.h - 12, mid = (y0 + end) / 2;
    if (f.busy) {
        cv.text(f.phase === 'clearing' ? 'Clearing...' : f.replies + ' control units answered', W / 2, mid, 34, t.text, { align: 'center', font: 'bold' });
        cv.roundRect(W / 2 - 200, mid + 30, 400, 8, 4, t.track);
        cv.roundRect(W / 2 - 200 + (Date.now() / 1400) % 1 * 310, mid + 30, 90, 8, 4, t.sel || t.accent);
        return;
    }
    if (f.detail) return detail(cv, G, t, f.detail, y0);
    if (!f.rows.length) {
        if (f.scanned) {
            cv.circle(W / 2, mid - 40, 38, G.withAlpha(GO, 0.2));
            cv.polyline([[W / 2 - 18, mid - 40], [W / 2 - 4, mid - 25], [W / 2 + 20, mid - 55]], 7, GO);
        }
        cv.text(f.scanned ? 'No faults stored' : 'No scan yet', W / 2, mid + 46, 32, f.scanned ? t.text : t.dim, { align: 'center', font: 'bold' });
        return;
    }
    const s = v.scroll;
    s.max = Math.max(0, f.rows.length * ROW - 8 - (end - y0));
    s.y = Math.max(0, Math.min(s.max, s.y));
    const sy = G.smooth('wolfFaults', s.y, 22);
    cv.clip(L, y0 - 4, R - L, end - y0 + 8);
    f.rows.forEach((d, i) => {
        const y = y0 + i * ROW - sy;
        if (y + ROW < y0 || y > end) return;
        const c = t[d.sev] || t.dim;
        const ty = Math.max(y0, y - 4), th = Math.min(end, y + 42) - ty;
        if (cv.own && th > 20) cv.target(L + 12, ty, R - L - 40, th, () => act.detail(d), 'fault' + i, 6);
        cv.roundRect(L + 18, y, 160, 36, 6, G.withAlpha(c, 0.22));
        cv.text(d.label, L + 98, y + 25, 20, c, { align: 'center', font: 'bold' });
        cv.text(d.code, L + 200, y + 29, 30, t.text, { font: 'bold' });
        cv.text(fit(cv, d.unit, 24, 270), L + 360, y + 27, 24, t.text, { font: 'label' });
        cv.text(fit(cv, d.text || 'No text known for this code', 21, R - 40 - (L + 650), { literal: true }), L + 650, y + 26, 21, t.dim, { literal: true });
        if (i < f.rows.length - 1) cv.fillRect(L + 18, y + 42, R - L - 60, 1, G.withAlpha(t.tick, 0.3));
    });
    cv.noclip();
    if (s.max) {
        const vis = end - y0, bh = Math.max(40, vis * vis / (vis + s.max)), bar = { x: R - 14, y: y0 + (vis - bh) * sy / s.max, w: 6, h: bh };
        cv.roundRect(bar.x, bar.y, bar.w, bar.h, 3, G.withAlpha(t.text, 0.35));
        cv.scroll = { y: y0, bar };
    }
}

function detail(cv, G, t, d, y0) {
    const c = t[d.sev] || t.dim, x = L + 18;
    cv.text(d.code, x, y0 + 50, 56, t.text, { font: 'bold' });
    cv.roundRect(x + 260, y0 + 10, 190, 44, 6, G.withAlpha(c, 0.22));
    cv.text(d.label, x + 355, y0 + 40, 24, c, { align: 'center', font: 'bold' });
    cv.text(d.unit + '  (0x' + d.addr + ')', x + 480, y0 + 43, 30, t.text, { font: 'label' });
    const lines = [''];
    (d.text || 'No text known for this code. Look it up by the code and the control unit.').split(' ').forEach((w) => {
        const s = lines[lines.length - 1], n = s ? s + ' ' + w : w;
        if (s && cv.textWidth(n, 30, { literal: true }) > R - L - 60) lines.push(w); else lines[lines.length - 1] = n;
    });
    lines.slice(0, 4).forEach((s, i) => cv.text(s, x, y0 + 118 + i * 42, 30, t.text, { literal: true }));
    cv.text(d.meaning, x, y0 + 130 + Math.min(4, lines.length) * 42, 24, t.dim, { font: 'label' });
}

module.exports = { draw, W, H, TABS };
