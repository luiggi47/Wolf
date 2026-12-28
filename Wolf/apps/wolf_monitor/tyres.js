'use strict';
/**
 * tyres.js - each wheel's pressure (bar), temperature (deg C) and the car's target pressure. Read only.
 *
 *   read('P', 'FL') -> { v, t, live, why }     'P' pressure, 'T' temperature; target('FL') -> bar or null
 *
 * From the car's own tyre signal (as M Vitals scales it), asked every 10 s. A car that does not fill it: from the
 * stability control's sensor blocks (UDS 22 DC98..DC9B at 0x29, tpms.js), one wheel at a time, on the same link as the
 * gauges. Which wheel a block belongs to is its own position field only: none, or the same one twice, is not shown.
 *
 * The sensors send only once the car has moved, so there is often nothing right after a start. A pressure near 0 is what
 * a car without the value sends, but from a wheel that had one since the ignition came on it is a flat tyre and counts.
 */
const { decodeBlock } = require('./tpms');

const WHEELS = ['FL', 'FR', 'RL', 'RR'], NAMES = { FL: 'Front left', FR: 'Front right', RL: 'Rear left', RR: 'Rear right' };
const DSC = 0x29;
const SIGNAL_MS = 45000, BLOCK_MS = 180000;       // a reading counts this long
const FIRST_MS = 15000;                           // the signal gets this long before the stability control is asked
const FAST_MS = 1500, SLOW_MS = 10000, RETRY_MS = 60000, FAILS = 4, TIMEOUT_MS = 900;
const SILENT = 60;                                // x 5 s without a telegram from the sensor: too old
const P = [0.5, 6], T = [-39, 150];
const inside = (r, v) => typeof v === 'number' && isFinite(v) && v >= r[0] && v <= r[1];

class Tyres {
    /** o: { active(): may the link be used, awake(), shown(): the Tyres page is up, now } */
    constructor(ctx, diag, o) {
        this.ctx = ctx; this.diag = diag; this.o = o; this.log = ctx.log; this.now = o.now || Date.now;
        this.sig = {}; this.blk = {}; this.goals = {}; this.had = {};
        this.unit = null; this.guess = null; this.fahrenheit = null;       // the car's display units
        this.started = this.now(); this.at = 0; this.i = 0; this.misses = 0; this.asking = false; this.logged = {};
    }
    /** Vehicle.statusNewCurrentUnitsStatusExt */
    units(v) {
        const u = v && v.unitOfMeasurementAirPressure, d = v && v.unitOfMeasurementTemperature;
        this.unit = { 1: 'bar', 2: 'kpa', 3: 'psi', BAR: 'bar', KPA: 'kpa', PSI: 'psi' }[u] || this.unit;
        if (d === 1 || d === 'C') this.fahrenheit = false; else if (d === 2 || d === 'F') this.fahrenheit = true;
    }
    start() {
        const four = (v, name, fn) => WHEELS.forEach((w) => fn(w, v && v[name + w + 'H']));
        const once = (k, v) => { const s = JSON.stringify(v); if (!this.logged[k]) { this.logged[k] = 1; this.log.info('tyres: first ' + k + ' ' + s); } };
        this.ctx.signals.watch('de.bmw.infotainment.vehicle.TPMS', '1', {
            statusTyrePressure: (v) => { once('pressure', v); four(v, 'actualValuePressureTyre', (w, raw) => this._put(this.sig, 'P' + w, this._bar(raw))); },
            statusTyreTemperature: (v) => { once('temperature', v); four(v, 'actualValueTemperatureTyre', (w, raw) => this._put(this.sig, 'T' + w, this._deg(raw))); },
            statusTargetTyrePressure: (v) => four(v, 'targetPressureTyre', (w, raw) => { const b = this._bar(raw); if (inside([1, 6], b)) this.goals[w] = b; }),
        }, this.log, { pollMs: 10000 });
        this.timer = setInterval(() => this.tick(), 500);
        if (this.timer.unref) this.timer.unref();
        return this;
    }
    stop() { clearInterval(this.timer); }

    /** 0.1 a step in the car's pressure unit; until that is known, the one unit the value fits in, kept from then on */
    _bar(raw) {
        if (typeof raw !== 'number' || raw >= 65532) return null;
        const v = raw * 0.1;
        if (!this.unit && !this.guess) this.guess = v >= 0.5 && v <= 6 ? 'bar' : v >= 7 && v < 60 ? 'psi' : v >= 60 && v <= 600 ? 'kpa' : null;
        const u = this.unit || this.guess;
        return u === 'bar' ? v : u === 'psi' ? v / 14.5038 : u === 'kpa' ? v / 100 : null;
    }
    /** degrees + 40, in the car's temperature unit */
    _deg(raw) {
        if (typeof raw !== 'number' || raw === 65535) return null;
        const f = this.fahrenheit === null ? (this.unit || this.guess) === 'psi' : this.fahrenheit;
        return f ? (raw - 40 - 32) * 5 / 9 : raw - 40;
    }
    _put(to, k, v) {
        const p = k[0] === 'P', ok = p ? inside(P, v) || (this.had[k] && inside([0, 6], v)) : inside(T, v);
        if (!ok) return;
        if (p && v >= 1) this.had[k] = true;
        to[k] = { v, t: this.now() };
    }

    _signal(k) { const s = this.sig[k]; return s && this.now() - s.t < SIGNAL_MS ? s : null; }
    _block(k) { const s = this.blk[k]; return s && this.now() - s.t < BLOCK_MS ? s : null; }
    read(what, w) {
        const k = what + w, s = this.o.awake() ? this._signal(k) || this._block(k) : null;
        if (s) return { v: s.v, t: s.t, live: true };
        return { v: null, t: 0, live: false, why: !this.o.awake() ? 'Ignition off' : this.had['P' + w] ? 'No new data' : 'Shows after driving a little' };
    }
    target(w) { return this.goals[w] || null; }

    /** ask the stability control for the next wheel, where the car's signal gives no pressures or no temperatures */
    async tick() {
        const now = this.now();
        if (!this.o.awake()) this.had = {};          // after a start a 0 is "no value yet" again
        if (this.asking || now - this.started < FIRST_MS || !this.o.active()) return;
        if (WHEELS.every((w) => this._signal('P' + w) && this._signal('T' + w))) return;
        if (now - this.at < (this.misses >= FAILS ? RETRY_MS : this.o.shown() ? FAST_MS : SLOW_MS)) return;
        this.asking = true; this.at = now;
        const n = this.i, lo = 0x98 + n; this.i = (n + 1) % 4;
        let r = null;
        try { r = await this.diag.physical(DSC, 0x22, [0xDC, lo], TIMEOUT_MS, (u) => (u[0] === 0x62 && u[1] === 0xDC && u[2] === lo) || (u[0] === 0x7F && u[1] === 0x22)); } catch (e) { /* no link: tried again */ }
        this.asking = false;
        const b = r && r[0] === 0x62 ? decodeBlock(r.slice(3)) : null;
        if (!b) { this.misses++; return; }
        this.misses = 0;
        this.blocks = this.blocks || {};
        this.blocks[n] = b;
        const twice = Object.keys(this.blocks).some((i) => Number(i) !== n && this.blocks[i].position === b.position), w = WHEELS[b.position];
        if (!w) return;
        if (twice) { delete this.blk['P' + w]; delete this.blk['T' + w]; return; }
        if (b.noTelegram < 255 && b.noTelegram > SILENT) return;
        this._put(this.blk, 'P' + w, b.pressureBar); this._put(this.blk, 'T' + w, b.tempC);
        if (!this.goals[w] && inside([1, 6], b.targetBar)) this.goals[w] = b.targetBar;
    }
}
module.exports = { Tyres, WHEELS, NAMES };
