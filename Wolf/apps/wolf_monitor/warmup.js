'use strict';
/**
 * warmup.js - are the oil, the coolant and the transmission warm, and if not, in how many minutes. The estimate is
 * Warm-Up's (apps/warmup): the rise of the last 3 minutes, blended with a typical rate until 2 minutes are measured.
 *
 *   sample({ oilTemp, coolant, trans })        deg C or null, called often; one in 5 s is kept
 *   part(key, value, target, { rpm, speed }) -> { state, min, est }
 *     state: none (no value) | ready | off (engine not running) | stalled (not getting warmer) | warming
 *   verdict(parts) -> { kind: ready | cold | unknown, min }
 */
const TYPICAL = { oilTemp: { drive: 4, idle: 1.5 }, coolant: { drive: 7, idle: 3 }, trans: { drive: 3, idle: 0.8 } };
const PARTS = ['oilTemp', 'coolant', 'trans'], STEP_MS = 5000, SPAN_MS = 180000, RUNNING = 300;
const isNum = (x) => typeof x === 'number' && isFinite(x);

class Warmup {
    constructor(now) { this.now = now || Date.now; this.reset(); }
    reset() { this.hist = []; }
    sample(v) {
        const t = this.now(), last = this.hist[this.hist.length - 1];
        if (last && t - last.t < STEP_MS) return;
        this.hist.push(Object.assign({ t }, v));
        while (this.hist.length && t - this.hist[0].t > SPAN_MS) this.hist.shift();
    }
    _rate(key) {
        const p = this.hist.filter((h) => isNum(h[key]));
        if (p.length < 4) return { rate: null, span: 0 };
        const mx = p.reduce((a, h) => a + h.t, 0) / p.length, my = p.reduce((a, h) => a + h[key], 0) / p.length;
        let n = 0, d = 0;
        p.forEach((h) => { n += (h.t - mx) * (h[key] - my); d += (h.t - mx) * (h.t - mx); });
        return { rate: d ? n / d * 60000 : null, span: p[p.length - 1].t - p[0].t };
    }
    part(key, v, target, car) {
        if (!isNum(v)) return { state: 'none' };
        if (v >= target) return { state: 'ready' };
        if (!isNum(car.rpm) || car.rpm < RUNNING) return { state: 'off' };
        const m = this._rate(key), typ = TYPICAL[key][isNum(car.speed) && car.speed > 10 ? 'drive' : 'idle'];
        const w = Math.min(1, m.span / 120000), rate = isNum(m.rate) ? w * m.rate + (1 - w) * typ : typ;
        if (w > 0.8 && rate < 0.15) return { state: 'stalled' };
        return { state: 'warming', min: (target - v) / Math.max(0.15, rate), est: w < 0.5 };
    }
    verdict(parts) {
        const l = PARTS.map((k) => parts[k]), cold = l.filter((p) => p.state !== 'ready' && p.state !== 'none');
        if (cold.length) return { kind: 'cold', min: cold.every((p) => p.state === 'warming') ? Math.max.apply(null, cold.map((p) => p.min)) : null };
        return { kind: l.some((p) => p.state === 'none') ? 'unknown' : 'ready', min: null };
    }
}
module.exports = { Warmup, PARTS };
