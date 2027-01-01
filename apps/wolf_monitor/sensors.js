'use strict';
/**
 * sensors.js - the seven values and the engine speed, from the car's own signals where it sends them, else asked of the
 * engine unit (DME, 0x12) and the gearbox (EGS, 0x18). Read only: UDS 22, OBD 01, and 23 (a memory read) only for
 * bootmod3: its marker, its control blocks (bm3_blocks.js) and an address set in app.json. Bar and deg C throughout.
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
 *
 * Ethanol, the same for every sensor brand and CAN bus: the engine unit has turned the sensor's signal into a percentage,
 * and where the tune keeps it is what counts. Tried by itself, in this order:
 *   1. the standard values (ethanol.js: 550D, OBD 52), any tune
 *   2. bootmod3, when its marker is in the engine unit (looked for unless MHD is picked): a place found with the gauge's
 *      value on this build, else the two places known to hold it (ETH_AT and its copy), read only while both agree
 *   3. setGauge(what the flex gauge shows): looks for the place in bootmod3's block (bm3find.js, Flex Fuel's, unchanged) or,
 *      with MHD picked, or no tune picked and DME software MHD's places are known for, around MHD's own settings
 *      (mhdfind.js, experimental: no place is known there)
 * Everything found in the memory counts for the ignition cycle, then the marker is read again (flashed meanwhile?).
 */
const path = require('path');
const { Diag } = require('./kit/diag');
const { DidReader } = require('./kit/dids');
const { watchCondition } = require('./kit/condition');
const { EthanolReader, SOURCES, ramSource } = require('./ethanol');
const { Bm3Finder, markerRom, matches, MARKER_SIZE, TO_CONFIRM, hex } = require('./bm3find');
const { MhdFinder, program, baseOfProgram, BASE: MHD_BASE } = require('./mhdfind');
const { MARKER, BLOCK_SIZE, BLOCKS, baseOf } = require('./bm3_blocks');

const DME = 0x12;
const EVERY = { oilPress: 0, boost: 0, iat: 2000, trans: 4000, coolant: 4000, oilTemp: 4000, ethanol: 8000, baro: 60000, rpm: 500 };
const STALE = { oilPress: 4000, boost: 4000, iat: 12000, trans: 25000, coolant: 25000, oilTemp: 25000, ethanol: 60000, rpm: 3000 };
const SIGNAL_MS = 15000, RPM_LIVE_MS = 3000;
const FAILS = 3, RETRY_MS = 30000, RETRY_OIL_MS = 6000;
const MOVES = { oilPress: 0.08, transSig: 1, boostFes: 0.04 };          // a value that never changed by this much is doubtful
const KEYS = ['oilPress', 'boost', 'iat', 'trans', 'coolant', 'oilTemp', 'ethanol'];
const BACKGROUND_MS = 1000, SHOWN_MS = 60;
const CHECK_EVERY = 4000;
const LOOK_EVERY = 5000, GAUGE_WAIT = 5000, GAUGE_MS = 10 * 60000;         // a gauge value is looked for while it is fresh
// where bootmod3 keeps E% in its block, and the copy: seen on one build (SEEN), taken on others only while the two agree
const ETH_AT = 0x96, ETH_COPY = 0x140, SEEN = /^R4C9L8S02/, AGREE = 3;

const NO_FILE = { readFileSync() { throw new Error('none'); }, writeFileSync() {} };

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
        this.bm3Set = bm3 ? [bm3].concat(SOURCES) : null;
const keep = (name) => ({ file: ctx.dataDir ? path.join(ctx.dataDir, name) : null, fs: ctx.dataDir ? undefined : NO_FILE, log: this.log, now: this.now });
        this.finders = { bm3: new Bm3Finder((s) => this._memRead(s), keep('bm3find.json')).load(), mhd: new MhdFinder((s) => this._memRead(s), keep('mhdfind.json')).load() };
        this.tune = null;           // this ignition: { rom, base } of bootmod3's marker, { none, why } without it; null: not looked yet
        this.known = false;         // the two known places agree
        this.agreed = 0; this.gauge = null; this.lookAt = 0; this.ethAsked = false;
        this.eth = new EthanolReader((s) => this._ethRead(s), { sources: this._ethSources(), now: this.now });
        this.ethMoved = false;
        this.mhdAuto = false;       // no tune picked, but the DME software is one MHD's places are known for
        this.check = null;          // the check page is open: { at, base, bytes, moved, why }
    }

    /* ---------- ethanol: which places are read ---------- */
    _mhd() { return this.o.platform() === 'mhd' || (this.mhdAuto && this.o.platform() === 'off'); }
    get finder() { return this.finders[this._mhd() ? 'mhd' : 'bm3']; }
    _ethSources() {
        if (this.bm3Set && this.o.platform() === 'bm3') return this.bm3Set;
        const f = this.finder.s.found, t = this.tune;
        if (!t || t.none || !(f || this.known)) return SOURCES;
        const at = f ? { address: hex(f.address), type: f.type, exact: true } : { address: hex(t.base + ETH_AT), copy: hex(t.base + ETH_COPY), type: 'u8', exact: true };
        const id = at.address + at.type + at.copy;
        if (!this.bm3Now || this.bm3Now.id !== id) this.bm3Now = { id, list: [ramSource(at)].concat(SOURCES) };
        return this.bm3Now.list;
    }
    _newSources() {
        const l = this._ethSources();
        if (l === this.eth.sources) return;
        this.eth.setSources(l); this.ethMoved = false; this.fails.ethanol = 0; this.triedAt.ethanol = 0;
    }
    /** another tune, or a new ignition cycle: looked for anew */
    _anew() { this.tune = null; this.mhdAuto = false; this.known = false; this.agreed = 0; this.lookAt = 0; this.ethAsked = false; this._newSources(); }
    /** the platform setting changed */
    platformChanged() { this._anew(); }

    /** What the flex gauge shows now (%), or 0: forget what was found with it. */
    setGauge(v) {
        this.gauge = null;
        if (!(v > 0)) { this.finders.bm3.forget(); this.finders.mhd.forget(); this._newSources(); return; }
        this.gauge = { v, at: this.now() };
    }

    /** Memory reads: only bootmod3's marker and control blocks, or MHD's 1 KB with MHD picked; never during a fault scan. */
    _memRead(s) {
        const d = s.data, at = ((d[1] << 24) | (d[2] << 16) | (d[3] << 8) | d[4]) >>> 0, inside = (from, n) => at >= from && at + d[5] <= from + n;
        if (this.stopped || !this.diag.available || this.o.paused() || !this.awake()) return Promise.resolve(undefined);
        if (s.sid === 0x22 && d[0] === 0xF1 && d[1] === 0x01) return this._ethRead(s);
        const ok = this._mhd() ? inside(MHD_BASE, BLOCK_SIZE) : inside(MARKER, MARKER_SIZE) || BLOCKS.some((b) => inside(b.base, BLOCK_SIZE));
        if (s.sid !== 0x23 || d[0] !== 0x14 || !ok) return Promise.reject(new Error('not the tune\'s memory'));
        return this._ethRead(s);
    }

    /** One step of the look, now and then, beside the other reads (not awaited: the oil pressure goes on). */
    _lookTick() {
        const c = this.eth.current(), now = this.now();
        if ((this.bm3Set && this.o.platform() === 'bm3') || this.looking || !this.ethAsked || now - this.lookAt < LOOK_EVERY) return;
        if (c && c.value > 0 && c.source !== 'RAM' && now - c.at < STALE.ethanol) { this.gauge = null; return; }    // a standard value is filled: nothing to look for
        this.lookAt = now; this.looking = true;
        const done = () => { this.looking = false; };
        this._look().catch((e) => { if (e.message !== 'cancelled') this.log.info('ethanol: ' + e.message); }).then(done, done);
    }
    async _look() {
        const f = this.finder;
        if (!this.tune && this._mhd()) {
            const id = program(await this._memRead({ sid: 0x22, data: [0xF1, 0x01] }));
            if (!id) return;                                             // no answer: asked again
            if (f.s.rom && f.s.rom !== id) f.forget();
            const base = baseOfProgram(id);
            this.log.info('ethanol: MHD, DME software ' + id + (base === null ? ', its memory is not known' : ''));
            this.tune = base === null ? { none: true, rom: id, why: 'DME software ' + id.slice(-4) + ' not known yet' } : { rom: id, base, mhd: true };
            this._newSources();
            return;
        }
        if (!this.tune) {
            let rom;
            try { rom = markerRom(await f.bytes(MARKER, MARKER_SIZE)); } catch (e) {
                if (/refuses/.test(e.message) && this.o.platform() === 'off') return this._lookMhd();
                if (/refuses/.test(e.message)) this.tune = { none: true, why: this.o.platform() === 'bm3' ? 'DME refuses memory reads' : null };
                throw e;
            }
            if (!rom && this.o.platform() === 'off') return this._lookMhd();
            if (!rom) { this.tune = { none: true, why: this.o.platform() === 'bm3' ? 'No bootmod3 in this DME' : null }; return; }
            if (f.s.rom && f.s.rom !== rom) { this.log.info('ethanol: bootmod3 build ' + f.s.rom + ' is now ' + rom); f.forget(); }
            const base = baseOf(rom);
            this.log.info('ethanol: bootmod3 build ' + rom + (base === null ? ', its memory is not known' : ''));
            this.tune = base === null ? { none: true, rom, why: 'bootmod3 build not known yet' } : { rom, base };
            this._newSources();
            return;
        }
        if (this.tune.none) return;
        const g = this.gauge;
        if (g && this.now() - g.at > GAUGE_MS) this.gauge = null;
        else if (g && this.now() - g.at >= GAUGE_WAIT) {
            const r = this.eth.current(), reads = r && r.source === 'RAM' && this.now() - r.at < STALE.ethanol;
            if (reads && Math.abs(r.value - g.v) <= AGREE) { f.s.ok = this.tune.rom; f.save(); this.gauge = null; return; }       // it is right
            if (f.s.found || (f.s.candidates && !f.s.candidates.length)) f.forget();      // (wrong, or nothing left: from the start)
            this.known = false; f.s.not = this.tune.rom;                 // (kept with the search: the known places are wrong here)
            const st = await f.scan(g.v);
            this._settle();
            if (!st.why) this.gauge = null;                              // else: tried again while the value is fresh
            this._newSources();
            return;
        }
        if (f.s.found) return;
        if (f.s.candidates && f.s.candidates.length) { await f.watch(); this._settle(); if (f.s.found) this._newSources(); return; }
        if (this.tune.mhd || this.known || f.s.not === this.tune.rom) return;
        const [a] = await f.bytes(this.tune.base + ETH_AT, 1), [b] = await f.bytes(this.tune.base + ETH_COPY, 1);
        this.agreed = a > 0 && b > 0 && a <= 100 && b <= 100 && Math.abs(a - b) <= AGREE ? this.agreed + 1 : 0;
        this.twoSay = a + ' / ' + b;
        if (this.agreed >= 2) { this.known = true; this.log.info('ethanol: bootmod3 reads ' + this.twoSay); this._newSources(); }
    }

    /** No tune picked and no bootmod3: DME software MHD's places are known for? Its memory is read once a gauge value is set. */
    async _lookMhd() {
        const id = program(await this._memRead({ sid: 0x22, data: [0xF1, 0x01] })), base = id && baseOfProgram(id), f = this.finders.mhd;
        if (!base) { this.tune = { none: true, why: null, sw: id }; return; }
        if (f.s.rom && f.s.rom !== id) f.forget();
        this.mhdAuto = true; this.tune = { rom: id, base, mhd: true };
        this.log.info('ethanol: DME software ' + id + ', looked at as MHD');
        this._newSources();
    }

    /* ---------- the check page: what was asked and answered, and the tune's 1 KB as it is ---------- */
    setCheck(on) { this.check = on ? { at: 0, base: null, bytes: null, moved: {}, why: null } : null; }
    _checkTick() {
        const c = this.check, now = this.now();
        if (!c || this.looking || !this.tune || now - c.at < CHECK_EVERY) return;
        // (MHD picked on software not known: the same 1 KB, only shown)
        const base = this.tune.none ? (this.o.platform() === 'mhd' ? MHD_BASE : null) : this.tune.base;
        if (base === null) return;
        c.at = now; this.looking = true;
        const done = () => { this.looking = false; };
        this.finder.bytes(base, BLOCK_SIZE).then((b) => {
            if (c.bytes) b.forEach((x, i) => { if (x !== c.bytes[i]) c.moved[i] = true; });
            c.base = base; c.bytes = b; c.why = null;
        }).catch((e) => { if (e.message !== 'cancelled') c.why = e.message; }).then(done, done);
    }
    /** for the page; gauge: the value set in Settings */
    checkView(gauge) {
        const c = this.check || {}, t = this.tune, f = this.finder, s = f.s, bm3 = !this._mhd();
        const said = (k) => { const r = this.eth.results[k]; return k + ': ' + (!r ? 'not asked yet' : r.state === 'refused' ? 'refused, NRC ' + r.nrc.toString(16).toUpperCase() : r.state === 'ok' ? r.value + ' %' : r.state === 'none' ? 'no answer' : r.state + ' ' + (r.raw || '')); };
        const sw = t && (t.rom || t.sw), hits = c.bytes && gauge > 0 ? matches(c.bytes, gauge) : [], at = {};
        hits.forEach((h) => { at[h.split(':')[0]] = true; });
        return { lines: [
            (bm3 ? 'bootmod3 build ' : 'DME software ') + (!t ? 'not read yet' : sw ? sw.replace(/^0000/, '') + (t.none ? ' - not known' : ' - known') : bm3 ? '- none' : '-') + (t && t.sw ? ' (DME software)' : '') + '    ' + SOURCES.map((x) => said(x.key)).join('    '),
            (gauge > 0 ? 'Set in Settings: ' + gauge + ' %, ' + Object.keys(at).length + ' places fit' : 'Set in Settings: nothing') + '    Search: ' +
                (s.found ? 'found ' + hex(s.found.address) + ' ' + s.found.type : s.candidates ? s.candidates.length + ' left, ' + f.reads + ' reads, ' + s.scans + ' looks' : 'not started') + (f.why || c.why ? '    ' + (c.why || f.why) : ''),
        ], base: c.bytes ? hex(c.base) : null, bytes: c.bytes || null, hits: at, moved: c.moved || {},
        wait: c.bytes ? null : !this.diag.available ? 'No diagnostic link' : !this.awake() ? 'Ignition off' : !t ? 'Asking the engine unit' : t.none && this.o.platform() !== 'mhd' ? 'No memory to show: pick MHD or bootmod3 under Settings, Tuning platform' : c.why || 'Reading the memory' };
    }

    /** Several places left that say the same (a tune keeps the sensor's value and the one it uses): one of them is taken,
     * once all followed the gauge through a change, or move together near its value for two minutes. */
    _settle() {
        const f = this.finder, s = f.s, l = s.found ? [] : f.ranked().filter((c) => typeof c.now === 'number');
        const same = (x) => x.length && Math.max.apply(null, x.map((c) => c.now)) - Math.min.apply(null, x.map((c) => c.now)) <= 1;
        const live = l.filter((c) => c.moves >= 2), followed = s.scans > 1 && s.hi - s.lo >= TO_CONFIRM;
        const from = followed && same(l) ? l : f.reads >= 24 && same(live) ? live : [];
        if (from.length) f.pick(from[0].key);
    }

    /** why there is no ethanol value, short enough for its tile */
    _ethWhy(zero) {
        const t = this.tune, f = this.finder;
        if (t && t.none && !t.why && t.sw && this.gauge) return 'DME software ' + t.sw.slice(-4) + ' not known yet';
        // (no tune picked: only once a value was set)
        if (t && !t.none && !(this.mhdAuto && !this.gauge && !f.s.candidates)) return this.gauge ? 'Searching the tune\'s memory' : f.s.candidates && f.s.candidates.length ? (f.reads < 30 ? 'Searching the tune\'s memory' : 'Several places fit - tap here') : f.s.not === t.rom ? 'Not found, set gauge again' : 'Set gauge value in Settings';
        if (t && t.why) return t.why;
        if (zero) return 'DME sends 0 % - no sensor?';
        const said = SOURCES.map((s) => this.eth.results[s.key]).filter((r) => r && r.state === 'refused')[0];
        return said ? 'Not in this tune (NRC ' + said.nrc.toString(16).toUpperCase() + ')' : 'No answer from this DME';
    }

    _ethRead(s) {
const mem = s.sid === 0x23, d = s.data, size = mem ? d[5] : 0;
        const echo = (u) => (mem ? u[0] === 0x63 && u.length === 1 + size : u[0] === s.sid + 0x40 && d.every((b, i) => u[i + 1] === b)) || (u[0] === 0x7F && u[1] === s.sid);
        // (MHD's values are read with a 2-byte length, as mhd.js does)
        return this.diag.physical(DME, s.sid, mem && this._mhd() ? [0x24, d[1], d[2], d[3], d[4], 0, size] : d, 700, echo);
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
            if (c.value === 0 && !this.ethMoved) return { v: null, t: c.at, live: false, why: this._ethWhy(true) };
            const sure = c.source !== 'RAM' || !this.known || !!this.finder.s.found || SEEN.test(this.tune.rom) || this.finder.s.ok === this.tune.rom;
            return { v: c.value, t: c.at, live: true, info: sure ? null : 'Compare with your flex gauge' };
        }
        return { v: null, t: 0, live: false, why: this._why('ethanol') };
    }

    _why(k) {
        if (!this.awake()) return 'Ignition off';
        if (!this.diag.available) return 'No diagnostic link';
        if (this.o.paused()) return 'Paused: reading faults';
        if ((this.fails[k] || 0) >= FAILS) {
            if (k === 'ethanol') return this._ethWhy(false);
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
            this.ethAsked = true;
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
        this._lookTick();
        this._checkTick();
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
        if (!this.awake() && this.tune) this._anew();
        const next = () => { if (!this.stopped) { this.timer = setTimeout(() => this._loop(), this.o.visible() ? SHOWN_MS : BACKGROUND_MS); if (this.timer.unref) this.timer.unref(); } };
        (this.active() ? this.round() : Promise.resolve()).catch((e) => this.log.warn('sensors: ' + (e && e.message || e))).then(next);
    }
}

module.exports = { Sensors, OneAtATime, KEYS, EVERY, STALE };
