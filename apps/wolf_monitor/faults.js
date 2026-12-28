'use strict';
/**
 * faults.js - the fault reader: every control unit's fault memory, with texts, and clearing it. From Fault Scanner
 * (apps/dtc_scanner), which has the details pages this leaves out.
 *
 *   scan   UDS 19 02 <mask> to all units at once
 *   clear  UDS 14 FF FF FF to all units, then to each one with faults that did not confirm; then a scan again.
 *          Pressed twice, and only with the car known to stand still.
 *
 * While one runs, the gauges are not read (o.onBusy): the diagnostic link takes one of these at a time.
 */
const fs = require('fs');
const path = require('path');
const { parseDtcReply, statusInfo, hex, NRC } = require('./kit/diag');
const { ECU } = require('./kit/ecus');
const isIgnored = require('./ignored');
const { diagnosticText } = require('./diagnostic-text');
const OWN = require('./known_texts');

const DB = require('./kit/pack').open(path.join(__dirname, 'dtc_db'));
const SGBD = DB.json('sgbd_index.json');
const UNIT_NAMES = DB.json('unit_names.json');
const ARM_MS = 5000;
const RETRY_NRC = [0x22, 0x31, 0x33, 0x7E, 0x7F];
const SHARED = {};
Object.keys(ECU).forEach((a) => { SHARED[ECU[a]] = (SHARED[ECU[a]] || 0) + 1; });
const clean = (s) => String(s).replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/Ä/g, 'Ae')
    .replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ß/g, 'ss').replace(/[\x00-\x1f\x7f]/g, '');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const DEMO = [
    { addr: 0x12, dtcs: [{ code: '102A5A', status: 0x09 }, { code: '102A63', status: 0x08 }] },
    { addr: 0x40, dtcs: [{ code: '801CE5', status: 0x08 }] },
    { addr: 0x63, dtcs: [{ code: 'B7F81A', status: 0x0C }] },
    { addr: 0x29, dtcs: [{ code: '48069A', status: 0x08 }] },
    { addr: 0x30, dtcs: [{ code: '4823E8', status: 0x0C }] },
].concat([0x01, 0x06, 0x08, 0x10, 0x18, 0x21, 0x2A, 0x37, 0x44, 0x5D, 0x60, 0x61, 0x67, 0x78].map((addr) => ({ addr, dtcs: [] })));

class Faults {
    /** o: { diag, log, dataDir, all(): history too, demo(), standing(): true only when known to stand, onBusy(on), changed() } */
    constructor(o) {
        Object.assign(this, o);
        this.phase = 'idle';            // idle | scanning | clearing
        this.msg = ''; this.bad = false; this.replies = 0; this.armedAt = 0;
        this.file = path.join(o.dataDir, 'last_scan.json');
        this.idsFile = path.join(o.dataDir, 'ecu_ids.json');
        const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
        this.last = load(this.file, null);
        this.ids = load(this.idsFile, {});
        this.demoCleared = false;
    }
    get busy() { return this.phase !== 'idle'; }
    get armed() { return Date.now() - this.armedAt < ARM_MS; }

    list() { return this.last ? [].concat(...this.last.ecus.map((e) => e.dtcs.map((d) => Object.assign({ addr: e.addr }, d)))) : []; }
    say(msg, bad) { this.msg = msg; this.bad = !!bad; this.changed(); }

    _variant(a) {
        const v = this.ids[hex(a)] ? SGBD[hex(a) + ' ' + this.ids[hex(a)]] : null;
        return v && /^[A-Za-z0-9_]+$/.test(v) ? v : null;
    }
    unit(a) {
        const v = this._variant(a);
        if (v && UNIT_NAMES[v]) return clean(UNIT_NAMES[v]);
        if (ECU[a]) return SHARED[ECU[a]] > 1 && !v ? ECU[a] + ' (0x' + hex(a) + '?)' : ECU[a];
        return v || 'ECU 0x' + hex(a);
    }
    /** the fault's text, '' when none is known; one that may belong to another unit type says so */
    text(addr, raw) {
        const code = String(raw).toUpperCase().padStart(6, '0'), key = hex(addr) + ':' + code, v = this._variant(addr);
        const own = OWN[key] || DB.get('dtc_texts.json', key)
            || (v && DB.get('tables/variant/' + v.toLowerCase() + '.json', code)) || DB.get('tables/addr/' + hex(addr) + '.json', code)
            || (v && DB.get('texts/' + v + '.json', code));
        const say = (s) => (isIgnored(code) ? 'BMW: can be ignored. ' : '') + diagnosticText(clean(s));
        if (own) return say(own);
        const c = DB.get('code_texts.json', code);
        if (c && typeof c === 'object' && c[hex(addr)]) return say(c[hex(addr)]);
        const any = OWN['*:' + code] || DB.get('dtc_texts.json', '*:' + code) || (typeof c === 'string' && c) || DB.get('tables/codes.json', code);
        if (any) return (v ? '' : 'Other unit type: ') + say(any);
        const n = DB.get('tables/ambiguous.json', code);
        return n > 0 ? n + ' possible texts (depends on unit type)' : isIgnored(code) ? 'BMW: can be ignored' : '';
    }

    async _run(phase, fn) {
        if (this.busy) return;
        this.phase = phase; this.replies = 0; this.msg = ''; this.bad = false;
        this.onBusy(true); this.changed();
        try { await fn(); } catch (e) { this.log.warn(phase + ' failed: ' + (e && e.message || e)); this.say((phase === 'scanning' ? 'Scan failed: ' : 'Clearing failed: ') + (e && e.message || e), true); }
        this.phase = 'idle';
        this.onBusy(false); this.changed();
    }

    scan() { return this._run('scanning', () => this._scan()); }

    async _scan() {
        let ecus;
        const demo = this.demo();
        if (demo) {
            for (let i = 1; i <= DEMO.length; i++) { await wait(60); this.replies = i; this.changed(); }
            ecus = JSON.parse(JSON.stringify(DEMO));
            if (this.demoCleared) ecus.forEach((e) => { e.dtcs = e.dtcs.filter((d) => d.status & 1); });
        } else {
            if (!this.diag.available) throw new Error('no diagnostic link');
            const params = [0x02, this.all() ? 0xFF : 0x0C];
            const res = await this.diag.functional(0x19, params, { onReply: (e, n) => { this.replies = n; this.changed(); } });
            ecus = Array.from(res.entries()).map(([addr, uds]) => {
                const p = parseDtcReply(uds, params);
                return { addr, dtcs: p.dtcs, refused: !p.ok };
            });
            if (!ecus.length) return this.say('No control unit answered - ignition on?', true);      // (the last scan is kept)
        }
        this.last = { at: Date.now(), demo, ecus };
        if (!demo) {
            try { fs.writeFileSync(this.file, JSON.stringify(this.last)); } catch (e) { this.log.warn('save scan: ' + e); }
            await this._identify(ecus.filter((e) => e.dtcs.length).map((e) => e.addr));
        }
        ecus.sort((a, b) => b.dtcs.length - a.dtcs.length || a.addr - b.addr);
        const refused = ecus.filter((e) => e.refused).length;
        this.log.info('scan: ' + ecus.length + ' units, ' + this.list().length + ' faults, ' + refused + ' refused');
        this.say(refused ? refused + ' units answered but gave no fault list' : '');
    }

    /** the units with faults name themselves once (22 F1 50): it picks their fault texts */
    async _identify(addrs) {
        const todo = addrs.filter((a) => this.ids[hex(a)] === undefined);
        for (const a of todo) {
            this.say('Identifying control units...');
            const r = await this.diag.physical(a, 0x22, [0xF1, 0x50], 1500, (u) => (u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x50) || (u[0] === 0x7F && u[1] === 0x22)).catch(() => null);
            if (r) this.ids[hex(a)] = r[0] === 0x62 && r.length >= 6 ? hex(((r[3] << 16) | (r[4] << 8) | r[5]) >>> 0, 6) : '';
        }
        if (todo.length) { try { fs.writeFileSync(this.idsFile, JSON.stringify(this.ids)); } catch (e) { this.log.warn('save ids: ' + e); } }
    }

    /** The Clear button: the first press asks, the second within 5 s clears. */
    clear() {
        if (this.busy) return null;
        const units = this.last ? this.last.ecus.filter((e) => e.dtcs.length) : [];
        if (!units.length) { this.say(this.last ? 'Nothing to clear' : 'Scan first, then clear'); return null; }
        if (this.last.demo !== this.demo()) { this.say('Scan first, then clear'); return null; }
        if (!this.demo() && !this.standing()) { this.armedAt = 0; this.say('Only with the car standing still', true); return null; }
        if (!this.armed) {
            this.armedAt = Date.now();
            this.say('Clears ' + units.length + ' control units - press again within 5 s');
            setTimeout(() => { if (!this.busy && !this.armed) { if (/press again/.test(this.msg)) this.msg = ''; this.changed(); } }, ARM_MS + 50);
            return null;
        }
        this.armedAt = 0;
        return this._run('clearing', () => this._clear(units));
    }

    async _clear(units) {
        const failed = [];
        if (this.demo()) { await wait(500); this.demoCleared = true; } else {
            const all = await this.diag.functional(0x14, [0xFF, 0xFF, 0xFF], { idleMs: 5000 });
            for (const e of units) {
                const r = all.get(e.addr);
                if (r && r[0] === 0x54) continue;
                if (!this.standing()) { failed.push('the car moves'); break; }
                this.say('Clearing ' + this.unit(e.addr) + '...');
                const why = await this._clearUnit(e.addr);
                if (why) failed.push(this.unit(e.addr) + ': ' + why);
            }
        }
        this.log.info('clear: ' + (failed.length ? 'not: ' + failed.join('; ') : units.length + ' units'));
        this.phase = 'scanning';
        await wait(this.demo() ? 100 : 1500);
        await this._scan();
        if (failed.length) this.say('Not cleared - ' + failed.join('; '), true);
        else if (!this.bad) this.say(this.list().length ? 'Cleared. Still present: ' + this.list().length : 'Cleared');
    }

    /** null when cleared, else why not */
    async _clearUnit(addr) {
        const ask = () => this.diag.physical(addr, 0x14, [0xFF, 0xFF, 0xFF], 8000, (u) => u[0] === 0x54 || (u[0] === 0x7F && u[1] === 0x14));
        const session = (n) => this.diag.physical(addr, 0x10, [n], 3000, (u) => (u[0] === 0x50 && u[1] === n) || (u[0] === 0x7F && u[1] === 0x10));
        let r = await ask();
        if (r && r[0] === 0x7F && RETRY_NRC.indexOf(r[2]) >= 0) {
            const ext = await session(0x03);
            if (ext && ext[0] === 0x50) { r = (await ask()) || r; await session(0x01); }
        }
        if (r && r[0] === 0x54) return null;
        return !r ? 'no answer' : r[2] === 0x22 ? 'refused now (engine on? ignition only)' : r[2] === 0x88 ? 'stop the car first' : NRC[r[2]] || 'NRC ' + hex(r[2]);
    }
}

module.exports = { Faults, statusInfo, hex };
