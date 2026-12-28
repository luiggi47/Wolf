'use strict';
/**
 * sensors.js - the seven values and the engine speed, from the car's own signals where it sends them, else asked of the
 * engine unit (DME, 0x12) and the gearbox (EGS, 0x18). Read only: UDS 22, OBD 01, and 23 (a memory read) only for
 * bootmod3's ethanol channel when its address is set in app.json. Bar and deg C throughout.
 *
 *   read(key) -> { v, t, live, why, note }
 *     live   the value is recent enough to judge; why: what is wrong when it isn't; note: a doubt about a live value
 *
 * How long a reading counts: an asked one STALE[key] ms from its answer. A signal comes only when it changes, so it
 * counts while the engine speed (many times a second) keeps arriving, else SIGNAL_MS.
 *
 * Which identifier an engine unit fills differs: the candidates (app.json config.dids) are asked in order and the first
 * plausible answer is kept. The oil pressure ones are BMW's names from another engine unit's description (DME8FF): a
 * reading that never moved since the engine started says "not moving yet" and is not called OK (a low one still warns).
 */
const { Diag } = require('./kit/diag');
const { DidReader } = require('./kit/dids');
const { watchCondition } = require('./kit/condition');
const { EthanolReader, SOURCES, ramSource } = require('./ethanol');

const DME = 0x12;
const EVERY = { oilPress: 0, boost: 0, iat: 2000, trans: 4000, coolant: 4000, oilTemp: 4000, ethanol: 8000, baro: 60000, rpm: 500 };
const STALE = { oilPress: 4000, boost: 4000, iat: 12000, trans: 25000, coolant: 25000, oilTemp: 25000, ethanol: 60000, rpm: 3000 };
const SIGNAL_MS = 15000, RPM_LIVE_MS = 3000;
const FAILS = 3, RETRY_MS = 30000, RETRY_OIL_MS = 6000;
const MOVES = { oilPress: 0.08, transSig: 1, boostFes: 0.04 };          // a value that never changed by this much is doubtful
const KEYS = ['oilPress', 'boost', 'iat', 'trans', 'coolant', 'oilTemp', 'ethanol'];
const BACKGROUND_MS = 1000, SHOWN_MS = 60;

/** One request to a unit at a time (the replies of two reads of a unit can be told apart, their refusals can't). */
class OneAtATime extends Diag {
    physical(...a) {
        const p = (this._chain || Promise.resolve()).then(() => super.physical(...a));
        this._chain = p.catch(() => {});
        return p;
    }
    /** a request to all units waits for the one out, and holds the next ones back until its answers are in */
    functional(...a) {
        const p = (this._chain || Promise.resolve()).then(() => super.functional(...a));
        this._chain = p.catch(() => {});
        return p;
    }
}

class Sensors {
    /** o: { visible(), paused(), platform(), onDriveMode(raw), onUnits(v), now } */
    constructor(ctx, diag, o) {
        this.ctx = ctx; this.log = ctx.log; this.diag = diag; this.o = o; this.now = o.now || Date.now;
        this.cfg = (ctx.spec.config && ctx.spec.config.dids) || {};
        this.rd = new DidReader(diag, { ecu: DME });
        this.sig = {};              // the car's signals: key -> { v, t }
        this.ask = {};              // asked values: key -> { v, t }
        this.first = {}; this.moved = {};
        this.fails = {}; this.triedAt = {}; this.pending = {};
        this.baro = 1.013; this.condition = undefined; this.psi = false;
        this.lastCar = 0; this.stopped = false; this.wasRunning = false; this.logged = {};
        const bm3 = ramSource((ctx.spec.config && ctx.spec.config.bm3Ethanol) || {});
        this.ethSources = { std: SOURCES, bm3: bm3 ? [bm3].concat(SOURCES) : SOURCES };
        this.eth = new EthanolReader((s) => this._ethRead(s), { sources: this._ethSources(), now: this.now });
        this.ethMoved = false;
    }

    _ethSources() { return this.o.platform() === 'bm3' ? this.ethSources.bm3 : this.ethSources.std; }
    /** the platform setting changed */
    platformChanged() { const l = this._ethSources(); if (l !== this.eth.sources) this.eth.setSources(l); }

    _ethRead(s) {
        const echo = (u) => (s.sid === 0x23 ? u[0] === 0x63 : u[0] === s.sid + 0x40 && s.data.every((b, i) => u[i + 1] === b)) || (u[0] === 0x7F && u[1] === s.sid);
        return this.diag.physical(DME, s.sid, s.data, 700, echo);
    }

    _move(k, v) {
        if (this.first[k] === undefined) this.first[k] = v;
        else if (Math.abs(v - this.first[k]) >= MOVES[k]) this.moved[k] = true;
    }
    _sig(k, v) {
        if (v === null || !isFinite(v)) return;
        this.lastCar = this.now();
        this.sig[k] = { v, t: this.lastCar };
        if (MOVES[k]) this._move(k, v);
    }

    start() {
        const raw = (x, f, off, bad) => (typeof x === 'number' && x !== bad ? x * f + off : null);
        const w = (iface, h, opt) => this.ctx.signals.watch(iface, '1', h, this.log, opt);
        w('de.bmw.infotainment.vehicle.CDS', {
            statusEngineSpeed2: (v) => this._sig('rpm', raw(v && v.actualValueRPMEngineCrankshaft, 0.25, 0, 65535)),
            statusEngineTemperature: (v) => {
                this._sig('coolant', raw(v && v.temperatureEngineDrive, 1, -48, 255));
                this._sig('oilTemp', raw(v && v.temperatureEngineOilDrive, 1, -48, 255));
            },
        });
        w('de.bmw.infotainment.vehicle.Vehicle', { statusNewCurrentUnitsStatusExt: (v) => {
            if (this.o.onUnits) this.o.onUnits(v);
            const u = v && v.unitOfMeasurementAirPressure;
            this.psi = u === 3 || /PSI/i.test(String(u));            // 1 bar, 2 kPa, 3 psi
        } });
        // (one watch an interface: the driving mode, for the exhaust valve, comes with it)
        w('de.bmw.infotainment.drivingexcitement.FES', { statusFESVehicleDynamicSwitchHMI: (v) => { if (this.o.onDriveMode) this.o.onDriveMode(v && v.actualValueModeDrivingExperience); },
            statusSwitchDriveDynamicSport2: (v) => {
            const b = raw(v && v.displayBoostPressure, 0.01, 0, 255);          // 0.01 bar a step; a car in psi: 0.1 psi
            this._sig('boostFes', b !== null && this.psi ? b * 10 / 14.5038 : b);
        } });
        w('de.bmw.infrastructure.analytics.BasicDataSet', { basicDataSet: (v) => this._sig('transSig', raw(v && v.valueTemperatureTransmissionOil, 1, -48, 255)) });
        watchCondition(this.ctx.signals, this.log, (n) => { this.condition = n; });
        this._loop();
        return this;
    }
    stop() { this.stopped = true; clearTimeout(this.timer); }

    /** the engine speed now, or null */
    rpm() {
        const s = this.sig.rpm, a = this.ask.rpm, now = this.now();
        if (s && now - s.t < RPM_LIVE_MS) return s.v;
        if (a && now - a.t < STALE.rpm) return a.v;
        return null;
    }
    /** false: the car said its ignition is off (nothing is asked then) */
    awake() { const r = this.rpm(); return (r !== null && r > 400) || this.condition === undefined || this.condition >= 7; }

    _signal(k) {
        const s = this.sig[k], now = this.now(), eng = this.sig.rpm;
        if (!s) return null;
        return now - s.t < SIGNAL_MS || (eng && now - eng.t < RPM_LIVE_MS) ? s : null;
    }

    /** the live value of key from the best source, or null */
    _best(k) {
        const now = this.now(), a = this.ask[k], asked = a && now - a.t < STALE[k] ? a : null;
        if (k === 'oilPress' || k === 'iat') return asked;
        if (k === 'coolant' || k === 'oilTemp') return this._signal(k) || asked;
        if (k === 'trans') return asked || (this.moved.transSig ? this._signal('transSig') : null);
        if (k === 'boost') return (this.moved.boostFes && this._signal('boostFes')) || asked;
        return null;
    }

    read(k) {
        if (k === 'ethanol') return this._ethanol();
        const b = this._best(k);
        if (b) {
            const doubt = k === 'oilPress' && !this.moved.oilPress;
            // a signal unchanged for minutes is read again each time it is judged: its time is the engine speed's
            const t = b === this.ask[k] ? b.t : Math.max(b.t, (this.sig.rpm || b).t);
            return { v: b.v, t, live: true, note: doubt ? 'Not moving yet - not confirmed' : null };
        }
        return { v: null, t: 0, live: false, why: this._why(k) };
    }

    _ethanol() {
        const c = this.eth.current();
        if (c && this.now() - c.at < STALE.ethanol) {
            if (c.value > 0) this.ethMoved = true;
            // 0 % all along: a DME without an ethanol sensor answers that too, so it is no reading
            if (c.value === 0 && !this.ethMoved) return { v: null, t: c.at, live: false, why: 'DME sends 0 % - no sensor?' };
            return { v: c.value, t: c.at, live: true };
        }
        return { v: null, t: 0, live: false, why: this._why('ethanol') };
    }

    _why(k) {
        if (!this.awake()) return 'Ignition off';
        if (!this.diag.available) return 'No diagnostic link';
        if (this.o.paused()) return 'Paused: reading faults';
        if ((this.fails[k] || 0) >= FAILS) {
            if (k === 'ethanol') return 'No answer from this DME';
            const raws = (this.cfg[k] || []).map((c) => this.rd.raws[this.rd.key(c)]).filter(Boolean);
            return raws.some((r) => /NRC/.test(r.why)) ? 'Not offered by this car' : raws.some((r) => r.why === 'out of range') ? 'Implausible answer' : 'No answer';
        }
        return 'Waiting for data';
    }

    /* ---------- asking ---------- */
    _due(k) {
        const now = this.now(), t = this.triedAt[k] || 0;
        if ((this.fails[k] || 0) >= FAILS) return now - t >= (k === 'oilPress' ? RETRY_OIL_MS : RETRY_MS);
        return now - t >= EVERY[k];
    }
    /** what the car sends by itself is not asked */
    _wanted(k) {
        if (k === 'rpm') return !(this.sig.rpm && this.now() - this.sig.rpm.t < RPM_LIVE_MS);
        if (k === 'coolant' || k === 'oilTemp') return !this._signal(k);
        if (k === 'boost') return !(this.moved.boostFes && this._signal('boostFes'));
        return true;
    }

    async _one(k) {
        this.triedAt[k] = this.now();
        let v = null;
        if (k === 'ethanol') {
            await this.eth.poll();
            const c = this.eth.current();
            v = c && this.now() - c.at < 5000 ? c.value : null;
        } else {
            const list = this.cfg[k] || [];
            const n = this.rd.pick[k];
            v = await this.rd.value(k, list);
            if (v !== null && n !== this.rd.pick[k]) this.log.info(k + ': read with ' + DidReader.label(list[this.rd.pick[k]]));
        }
        if (v === null) {
            this.fails[k] = (this.fails[k] || 0) + 1;
            if (this.fails[k] === FAILS && !this.logged[k]) {
                this.logged[k] = true;
                this.log.info(k + ': nothing usable: ' + (this.cfg[k] || []).map((c) => DidReader.label(c) + ' ' + ((this.rd.raws[this.rd.key(c)] || {}).why || '')).join(', '));
            }
            return;
        }
        this.fails[k] = 0;
        if (k === 'baro') { this.baro = v; return; }
        if (k === 'ethanol') return;
        // the pressures are absolute: over the outside air's
        if (k === 'oilPress' || k === 'boost') v -= this.baro;
        if (MOVES[k]) this._move(k, v);
        this.ask[k] = { v, t: this.now() };
    }

    active() {
        if (!this.diag.available || this.o.paused() || !this.awake()) return false;
        const r = this.rpm();
        return this.o.visible() || (r !== null && r > 400);
    }

    /** one round: the outside pressure when due, the oil pressure and boost, and the slow value longest due */
    async round() {
        // an engine started again: its oil pressure has to move again to count as confirmed
        const r = this.rpm(), runs = r !== null && r > 400;
        if (runs && !this.wasRunning) { delete this.first.oilPress; delete this.moved.oilPress; }
        this.wasRunning = runs;
        const go = async (k) => { if (this.active() && this._wanted(k) && this._due(k)) await this._one(k); };
        await go('baro');
        await go('rpm');
        await go('oilPress');
        await go('boost');
        const slow = ['iat', 'trans', 'coolant', 'oilTemp', 'ethanol'].filter((k) => this._wanted(k) && this._due(k))
            .sort((a, b) => (this.triedAt[a] || 0) + EVERY[a] - (this.triedAt[b] || 0) - EVERY[b])[0];
        if (slow) await go(slow);
    }

    _loop() {
        if (this.stopped) return;
        const next = () => { if (!this.stopped) { this.timer = setTimeout(() => this._loop(), this.o.visible() ? SHOWN_MS : BACKGROUND_MS); if (this.timer.unref) this.timer.unref(); } };
        (this.active() ? this.round() : Promise.resolve()).catch((e) => this.log.warn('sensors: ' + (e && e.message || e))).then(next);
    }
}

module.exports = { Sensors, OneAtATime, KEYS, EVERY, STALE };
