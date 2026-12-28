'use strict';
/**
 * alarms.js - when a value is past the limit set for it. No drawing, no car: update() gets the readings, view() says
 * what to show.
 *
 *   level   'alarm'   past the limit: red, flashing until acknowledged
 *           'warn'    close to it (margin): amber
 *           'ok'      live, and inside the limit
 *           'nodata'  a limit is set but there is no live reading to judge: never shown as OK
 *           'idle'    not judged now (oil pressure with the engine off)
 *           'off'     no limit set
 *
 * An alarm needs HITS new readings past the limit, spread over at least HOLD_MS (one bad reading is not one), and ends
 * once the value was back inside by the hysteresis for CLEAR_MS. While one is up and the readings stop, it stays up.
 * Acknowledged, it stops flashing (still red) and flashes again after REMIND_MS if the value is still past the limit.
 *
 * Oil pressure: the low limit grows with the engine speed, from the idle limit (at IDLE_RPM and below) to the limit at
 * speed (at HIGH_RPM and above), and is judged only with the engine running for START_MS (the pressure builds first).
 */
const HITS = 2, HOLD_MS = 350, CLEAR_MS = 1500, REMIND_MS = 60000, START_MS = 4000;
const IDLE_RPM = 1000, HIGH_RPM = 4000, RUNNING_RPM = 450;

/** The oil pressure limit at this engine speed; idle / high: the two settings (0 = off). null: none here. */
function oilLimit(rpm, idle, high) {
    if (!(idle > 0) && !(high > 0)) return null;
    if (!(idle > 0)) return rpm >= HIGH_RPM ? high : null;
    if (!(high > 0)) return idle;
    const f = Math.max(0, Math.min(1, (rpm - IDLE_RPM) / (HIGH_RPM - IDLE_RPM)));
    return idle + (high - idle) * f;
}

class Alarms {
    /** channels: [{ key, margin, hyst }]; early: () => amber wanted */
    constructor(channels, opts) {
        this.channels = channels;
        this.now = (opts && opts.now) || Date.now;
        this.early = (opts && opts.early) || (() => true);
        this.state = {};
        channels.forEach((c) => { this.state[c.key] = { level: 'off', since: 0, ackAt: 0, hits: 0, firstHit: 0, okSince: 0, lastT: 0 }; });
        this.runSince = 0;
        this.events = [];           // alarms so far, newest first: { key, side, v, limit, at, end, seen }
    }

    /** The engine speed (null: not known): judged values that need a running engine wait for it. */
    engine(rpm) {
        if (rpm !== null && rpm > RUNNING_RPM) { if (!this.runSince) this.runSince = this.now(); } else this.runSince = 0;
    }
    get running() { return !!this.runSince; }
    get settled() { return !!this.runSince && this.now() - this.runSince >= START_MS; }

    /**
     * r: { v, t (when it was read), live } ; lim: { low, high } (null: none) ; needs: the engine must run
     * Returns the level.
     */
    update(key, r, lim, needs) {
        const c = this.channels.find((x) => x.key === key), s = this.state[key], now = this.now();
        const low = lim && lim.low != null ? lim.low : null, high = lim && lim.high != null ? lim.high : null;
        const quiet = (level) => { this._end(s, now); s.level = level; s.hits = 0; s.okSince = 0; s.ackAt = 0; s.limit = null; s.side = null; return level; };
        if (low === null && high === null) return quiet('off');
        if (needs && !this.running) return quiet('idle');
        if (!r || !r.live || typeof r.v !== 'number' || !isFinite(r.v)) {
            if (s.level === 'alarm') { s.lost = true; return s.level; }
            return quiet('nodata');
        }
        s.lost = false;
        if (needs && !this.settled) return quiet('idle');
        const v = r.v, fresh = r.t !== s.lastT;
        s.lastT = r.t;
        const past = low !== null && v < low ? 'low' : high !== null && v > high ? 'high' : null;
        if (past) {
            s.okSince = 0;
            if (fresh) { if (!s.hits || s.pastSide !== past) { s.firstHit = now; s.hits = 0; } s.hits++; s.pastSide = past; }
            if (s.level === 'alarm') {
                s.side = past; s.limit = past === 'low' ? low : high;
                const e = s.event;
                if (e && e.side === past && (past === 'low' ? v < e.v : v > e.v)) e.v = v;          // the worst reading
                if (s.ackAt && now - s.ackAt >= REMIND_MS) s.ackAt = 0;
                return s.level;
            }
            if (s.hits >= HITS && now - s.firstHit >= HOLD_MS) {
                s.level = 'alarm'; s.since = now; s.ackAt = 0; s.side = past; s.limit = past === 'low' ? low : high;
                s.event = { key, side: past, v, limit: s.limit, at: now, end: 0, seen: false };
                this.events.unshift(s.event);
                this.events.length = Math.min(this.events.length, 20);
                return s.level;
            }
        } else s.hits = 0;
        if (s.level === 'alarm') {
            const h = c.hyst || 0;
            const inside = (low === null || v >= low + h) && (high === null || v <= high - h);
            if (!inside) { s.okSince = 0; return s.level; }
            if (!s.okSince) s.okSince = now;
            if (now - s.okSince < CLEAR_MS) return s.level;
            this._end(s, now);
        }
        const m = this.early() ? c.margin || 0 : 0;
        const near = m && low !== null && v < low + m ? 'low' : m && high !== null && v > high - m ? 'high' : past;
        s.side = near || null; s.limit = near === 'low' ? low : near === 'high' ? high : high !== null ? high : low;
        s.level = near ? 'warn' : 'ok';
        return s.level;
    }

    _end(s, now) { if (s.event) { s.event.end = now; s.event = null; } }

    level(key) { return this.state[key].level; }
    limit(key) { return this.state[key].limit; }

    /** The alarms up now, the channels' order: { key, side, limit, acked, lost } */
    active() {
        return this.channels.map((c) => Object.assign({ key: c.key }, this.state[c.key])).filter((s) => s.level === 'alarm')
            .map((s) => ({ key: s.key, side: s.side, limit: s.limit, acked: !!s.ackAt, lost: !!s.lost }));
    }
    warnings() {
        return this.channels.filter((c) => this.state[c.key].level === 'warn')
            .map((c) => ({ key: c.key, side: this.state[c.key].side, limit: this.state[c.key].limit }));
    }
    /** an alarm nobody acknowledged: the screen flashes */
    get flashing() { return this.active().some((a) => !a.acked); }

    ack() { const now = this.now(); this.channels.forEach((c) => { const s = this.state[c.key]; if (s.level === 'alarm') { s.ackAt = now; if (s.event) s.event.seen = true; } }); }
    /** the page is on screen: the alarms up now were seen */
    seeing() { this.channels.forEach((c) => { const s = this.state[c.key]; if (s.event) s.event.seen = true; }); }
    /** the newest alarm that came and went while the page was not on screen, or null */
    missed() { return this.events.find((e) => !e.seen && e.end) || null; }
    dismiss() { this.events.forEach((e) => { if (e.end) e.seen = true; }); }
}

module.exports = { Alarms, oilLimit, HOLD_MS, CLEAR_MS, REMIND_MS, START_MS, IDLE_RPM, HIGH_RPM, RUNNING_RPM };
