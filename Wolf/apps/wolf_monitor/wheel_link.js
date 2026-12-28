'use strict';
/**
 * wheel_link.js - what cancel_hold.js reads the body unit's (BDC) steering-wheel keys with: Wolf Monitor's shared link,
 * reads (UDS 22) only. In place of Engine Config's own second link, so that the keys and the gauges take turns.
 *
 *   onGap()   called when the answers paused for GAP_MS (a fault scan, a slow unit): the key may have been let go
 *             meanwhile, so what was held before counts no more
 *   a unit that does not answer is left alone for REST_MS after MISSES tries: each one keeps the gauges waiting
 */
const TIMEOUT_MS = 500, GAP_MS = 1200, MISSES = 3, REST_MS = 10000;

class WheelLink {
    constructor(diag, o) { this.diag = diag; this.onGap = o.onGap; this.now = o.now || Date.now; this.last = 0; this.missed = 0; this.restUntil = 0; }
    get available() { return this.diag.available && this.now() >= this.restUntil; }
    async read(ecu, did) {
        const hi = did >> 8, lo = did & 0xFF;
        const r = await this.diag.physical(ecu, 0x22, [hi, lo], TIMEOUT_MS, (u) => (u[0] === 0x62 && u[1] === hi && u[2] === lo) || (u[0] === 0x7F && u[1] === 0x22)).catch(() => null);
        const t = this.now();
        if (!r) { if (++this.missed >= MISSES) { this.missed = 0; this.restUntil = t + REST_MS; } return null; }
        this.missed = 0;
        if (t - this.last > GAP_MS) this.onGap();
        this.last = t;
        return r;
    }
}
module.exports = { WheelLink, GAP_MS };
