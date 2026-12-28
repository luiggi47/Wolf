'use strict';
/**
 * demo.js - a made-up drive for the preview (setting "Demo data", off on the car), shown with a DEMO badge. It starts
 * cold and is warm after a minute and a half (much faster than a car). Every 40 s:
 * normal driving, the transmission running warm (amber, 8 s), then the oil pressure falling (red, 14 to 22 s).
 */
class Demo {
    constructor(now) { this.now = now || Date.now; this.t0 = this.now(); }
    sample() {
        const t = (this.now() - this.t0) / 1000, c = t % 40, w = Math.sin(t / 5), pull = Math.max(0, Math.sin(t * 0.7));
        const rpm = 1600 + 3400 * pull, drop = c >= 14 && c < 22;
        const warm = (from, to, s) => from + (to - from) * Math.min(1, t / s), tr = warm(30, 88, 90);
        return {
            rpm, oilPress: drop ? 0.7 + 0.1 * w : 1.9 + 2.6 * pull + 0.05 * w, boost: -0.45 + 1.9 * pull, iat: 34 + 9 * pull,
            trans: t > 90 && c >= 6 && c < 12 ? 104 : tr + 2 * w, coolant: warm(45, 92, 50) + w, oilTemp: warm(40, 101, 80) + 3 * w, ethanol: 38.4,
        };
    }
    read(key) { return { v: this.sample()[key], t: this.now(), live: true }; }
    tyre(what, w) {
        const p = { FL: 2.3, FR: 2.4, RL: 2.2, RR: 2.6 }, d = { FL: 34, FR: 35, RL: 38, RR: 37 };
        return { v: (what === 'P' ? p : d)[w], t: this.now(), live: true };
    }
    target(w) { return w[0] === 'F' ? 2.4 : 2.6; }
}
module.exports = { Demo };
