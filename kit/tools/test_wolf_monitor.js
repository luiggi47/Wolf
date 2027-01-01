'use strict';

// Wolf Monitor (apps/wolf_monitor) without a car: the limits and alarms, the values against a fake engine unit, the fault
// reader, the exhaust valve through the shared link, and every page drawn in every state.
//   node kit/tools/test_wolf_monitor.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..'), APP = path.join(ROOT, 'apps', 'wolf_monitor'), KIT = path.join(ROOT, 'kit', 'runtime');
const load = Module._load;
Module._load = function (req, parent, isMain) {
    return load.call(this, req.startsWith('./kit/') ? path.join(KIT, req.slice(6)) : req, parent, isMain);
};
const { Alarms, oilLimit, START_MS, CLEAR_MS, REMIND_MS } = require(path.join(APP, 'alarms'));
const { Sensors, OneAtATime } = require(path.join(APP, 'sensors'));
const { Faults } = require(path.join(APP, 'faults'));
const { Controller } = require(path.join(APP, 'controller'));
const SPEC = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8'));
const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + ' :: ' + (e && e.stack)); } }

/* ---------- alarms ---------- */
function rig(early) {
    const c = { now: 1000000 };
    const a = new Alarms([{ key: 'oil', margin: 0.3, hyst: 0.1 }, { key: 'iat', margin: 8, hyst: 2 }], { now: () => c.now, early: () => early !== false });
    // n readings of v, 400 ms apart
    c.feed = (key, v, lim, n, needs, live) => { let l; for (let i = 0; i < (n || 1); i++) { c.now += 400; l = a.update(key, { v, t: c.now, live: live !== false }, lim, needs); } return l; };
    c.a = a;
    return c;
}

/* ---------- a fake car behind the signals ---------- */
function fakeCar(units) {
    const log = [], handlers = {};
    let onReply = () => {}, inFlight = 0;
    const car = { log, worst: 0, units, handlers,
        feed: (iface, field, v) => (handlers[iface] || []).forEach((h) => h[field] && h[field](v)) };
    car.signals = {
        watch: async (iface, inst, h) => { (handlers[iface] = handlers[iface] || []).push(h); return { available: true, shutdown() {} }; },
        proxy: async () => ({}), on: async (p, name, fn) => { onReply = fn; }, onAvailable: async (p, fn) => { fn(true); },
        call: async (p, m, r) => {
            const data = Array.from(r.udsData), key = [r.serviceID].concat(data).map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
            log.push(r.targetAddress.toString(16) + ':' + key);
            inFlight++; car.worst = Math.max(car.worst, inFlight);
            const to = r.targetAddress === 0xDF ? Object.keys(units).map(Number) : [r.targetAddress];
            setTimeout(() => {
                inFlight--;
                to.forEach((ecu) => {
                    if (!units[ecu]) return;
                    const a = units[ecu](key);
                    const uds = a === null ? null : a || [0x7F, r.serviceID, 0x31];
                    if (uds) onReply({ errorCode: 'NO_ERROR', udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, ecu, 0xF2, 0].concat(uds)) });
                });
            }, 2);
            return 'NO_ERROR';
        },
    };
    return car;
}
const hexBytes = (s) => s.match(/../g).map((x) => parseInt(x, 16));
const answers = (map) => (key) => (map[key] === undefined ? undefined : map[key] === null ? null : hexBytes(typeof map[key] === 'function' ? map[key]() : map[key]));
const EGS = answers({ '226000': '6260007D' });
const CDS = 'de.bmw.infotainment.vehicle.CDS';

(async () => {
    await t('oil limit grows with the engine speed; either end can be off', () => {
        assert.strictEqual(oilLimit(700, 1, 2), 1); assert.strictEqual(oilLimit(2500, 1, 2), 1.5); assert.strictEqual(oilLimit(6000, 1, 2), 2);
        assert.strictEqual(oilLimit(6000, 1, null), 1); assert.strictEqual(oilLimit(800, null, 2), null); assert.strictEqual(oilLimit(4500, null, 2), 2); assert.strictEqual(oilLimit(800, null, null), null);
    });
    await t('one bad reading is no alarm, two are; it is flashing until acknowledged and reminds', () => {
        const c = rig();
        assert.strictEqual(c.feed('iat', 40, { high: 60 }), 'ok');
        assert.strictEqual(c.feed('iat', 70, { high: 60 }), 'warn');
        assert.strictEqual(c.feed('iat', 40, { high: 60 }), 'ok');
        assert.strictEqual(c.feed('iat', 70, { high: 60 }, 2), 'alarm');
        assert(c.a.flashing); c.a.ack(); assert(!c.a.flashing); assert.strictEqual(c.a.level('iat'), 'alarm');
        c.now += REMIND_MS; c.feed('iat', 71, { high: 60 }); assert(c.a.flashing);
    });
    await t('the same reading judged many times counts once', () => {
        const c = rig(); let l;
        for (let i = 0; i < 20; i++) { c.now += 100; l = c.a.update('iat', { v: 90, t: 5, live: true }, { high: 60 }); }
        assert.strictEqual(l, 'warn');
    });
    await t('amber close to the limit, not with the early warning off', () => {
        assert.strictEqual(rig().feed('iat', 55, { high: 60 }), 'warn'); assert.strictEqual(rig(false).feed('iat', 55, { high: 60 }), 'ok');
    });
    await t('red ends after the value was back inside for a while', () => {
        const c = rig(); c.feed('iat', 70, { high: 60 }, 3);
        assert.strictEqual(c.feed('iat', 59, { high: 60 }, 10), 'alarm');            // not inside by the hysteresis
        assert.strictEqual(c.feed('iat', 50, { high: 60 }), 'alarm');
        c.now += CLEAR_MS; assert.strictEqual(c.feed('iat', 50, { high: 60 }), 'ok');
    });
    await t('oil pressure: judged only with the engine running and settled; 0 bar then is red', () => {
        const c = rig();
        c.a.engine(0); assert.strictEqual(c.feed('oil', 0, { low: 1 }, 5, true), 'idle');
        c.a.engine(800); assert.strictEqual(c.feed('oil', 0, { low: 1 }, 2, true), 'idle');
        c.now += START_MS; assert.strictEqual(c.feed('oil', 0, { low: 1 }, 3, true), 'alarm');
        c.a.engine(0); assert.strictEqual(c.feed('oil', 0, { low: 1 }, 1, true), 'idle');
        c.a.engine(null); assert.strictEqual(c.feed('oil', 3, { low: 1 }, 1, true), 'idle');
    });
    await t('no data is never OK, and does not end an alarm', () => {
        const c = rig();
        assert.strictEqual(c.feed('iat', 40, { high: 60 }, 1, false, false), 'nodata');
        assert.strictEqual(c.feed('iat', NaN, { high: 60 }), 'nodata');
        c.feed('iat', 70, { high: 60 }, 3); assert.strictEqual(c.feed('iat', null, { high: 60 }, 5, false, false), 'alarm');
        assert(c.a.active()[0].lost);
    });
    await t('no limit: off; an alarm missed while away is kept until dismissed', () => {
        const c = rig(); assert.strictEqual(c.feed('iat', 200, { high: null }, 5), 'off');
        c.feed('iat', 70, { high: 60 }, 3); c.feed('iat', 75, { high: 60 }); c.feed('iat', 40, { high: 60 }); c.now += CLEAR_MS; c.feed('iat', 40, { high: 60 });
        assert.strictEqual(c.a.missed().v, 75); c.a.dismiss(); assert.strictEqual(c.a.missed(), null);
    });

    /* ---------- the values ---------- */
    const DMEMAP = () => { let n = 0; return { '22F433': '62F43365', '224436': () => '624436' + (3500 + (n++ % 2) * 200).toString(16).padStart(4, '0'), '22F487': '62F487001F4000', '22F40F': '62F40F50',
        '0105': '410582', '015C': '415C91', '22550D': '62550D60', '0152': '415260', '0140': '4140FFFFFFFF', '010C': '410C0C80' }; };
    const sensorsFor = async (car, platform, cfg) => {
        const diag = await new OneAtATime(car.signals, quiet).init(); diag.quiet = true;
        const st = { paused: false, visible: true };
        const s = new Sensors({ signals: car.signals, log: quiet, spec: { config: Object.assign({}, SPEC.config, cfg) } }, diag, { visible: () => st.visible, paused: () => st.paused, platform: () => platform || 'off' });
        s.start(); s.st = st; s.diag = diag;
        return s;
    };
    await t('every value read and scaled; one request at a time', async () => {
        const car = fakeCar({ 0x12: answers(DMEMAP()), 0x18: answers({ '226000': '6260007D' }) }), s = await sensorsFor(car);
        await sleep(1500);
        const r = (k) => s.read(k);
        assert(Math.abs(r('oilPress').v - 2.6) < 0.25, 'oil ' + JSON.stringify(r('oilPress'))); assert.strictEqual(r('oilPress').note, null);
        assert(Math.abs(r('boost').v - 1.49) < 0.02, 'boost ' + r('boost').v);
        assert.strictEqual(r('iat').v, 40); assert.strictEqual(r('trans').v, 85); assert.strictEqual(r('coolant').v, 90); assert.strictEqual(r('oilTemp').v, 105);
        assert(Math.abs(r('ethanol').v - 37.6) < 0.1); assert.strictEqual(s.rpm(), 800);
        assert.strictEqual(car.worst, 1); s.stop();
    });
    await t('an oil pressure that never moves is not confirmed', async () => {
        const m = DMEMAP(); m['224436'] = '6244360DAC';
        const s = await sensorsFor(fakeCar({ 0x12: answers(m) })); await sleep(900);
        assert(s.read('oilPress').live); assert(/not confirmed/.test(s.read('oilPress').note)); s.stop();
    });
    await t('refused, 0 % ethanol, stale and paused: no reading, and why', async () => {
        const m = DMEMAP(); delete m['224436']; m['22550D'] = '62550D00'; m['0152'] = '415200';
        const s = await sensorsFor(fakeCar({ 0x12: answers(m), 0x18: EGS }));
        s.fails.oilPress = 2; await sleep(1500);
        assert.deepStrictEqual([s.read('oilPress').live, s.read('oilPress').why], [false, 'Not offered by this car']);
        assert.deepStrictEqual([s.read('ethanol').v, s.read('ethanol').live], [null, false]); assert(/0 %/.test(s.read('ethanol').why));
        assert(s.read('iat').live); s.st.paused = true; s.now = () => Date.now() + 60000;
        assert.deepStrictEqual([s.read('iat').live, s.read('iat').why], [false, 'Paused: reading faults']); s.stop();
    });
    await t('ignition off, or away with the engine off: nothing is asked', async () => {
        const car = fakeCar({ 0x12: answers(DMEMAP()) }), s = await sensorsFor(car);
        await sleep(300); car.feed('de.bmw.infrastructure.VehicleCondition', 'VehicleCondition', { statusConditionVehicle: 5 });
        s.ask = {}; await sleep(100); const n = car.log.length; await sleep(400);
        assert.strictEqual(car.log.length, n); assert.strictEqual(s.read('iat').why, 'Ignition off'); s.stop();
        const away = fakeCar({ 0x12: answers(DMEMAP()) }), a = await sensorsFor(away); a.st.visible = false; await sleep(50);
        const k = away.log.length; await sleep(1200); assert(away.log.length - k <= 1); a.stop();
    });
    await t('the car\'s own signals are used, and count only while they arrive', async () => {
        const car = fakeCar({}), s = await sensorsFor(car);
        car.feed(CDS, 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 8000 }); car.feed(CDS, 'statusEngineTemperature', { temperatureEngineDrive: 140, temperatureEngineOilDrive: 255 });
        assert.strictEqual(s.rpm(), 2000); assert.strictEqual(s.read('coolant').v, 92); assert.strictEqual(s.read('oilTemp').live, false);
        car.feed('de.bmw.infotainment.vehicle.Vehicle', 'statusNewCurrentUnitsStatusExt', { unitOfMeasurementAirPressure: 3 });
        [0, 145].forEach((b) => car.feed('de.bmw.infotainment.drivingexcitement.FES', 'statusSwitchDriveDynamicSport2', { displayBoostPressure: b }));
        assert(Math.abs(s.read('boost').v - 1) < 0.01, 'psi car ' + s.read('boost').v);
        s.now = () => Date.now() + 20000; assert.strictEqual(s.rpm(), null); assert.strictEqual(s.read('coolant').live, false); s.stop();
    });
    await t('bootmod3: the memory channel is read only when picked and its address is set', async () => {
        const cfg = { bm3Ethanol: { address: '60038096', type: 'u8', exact: true } };
        const m = DMEMAP(); m['2314600380960' + '1'] = '6337';
        const car = fakeCar({ 0x12: answers(m), 0x18: EGS }), s = await sensorsFor(car, 'bm3', cfg); await sleep(1500);
        assert.strictEqual(s.read('ethanol').v, 55); s.stop();
        for (const [p, c] of [['off', cfg], ['bm3', {}]]) { const x = fakeCar({ 0x12: answers(DMEMAP()), 0x18: EGS }), y = await sensorsFor(x, p, c); await sleep(1200); assert(x.log.indexOf('12:22550D') >= 0); assert(!x.log.some((l) => /^12:23/.test(l))); y.stop(); }
    });

    /* ---------- ethanol on bootmod3 ---------- */
    const BASE = 0x60038000, MARK = 0x807FFE50;
    // an engine unit with bootmod3's marker and block; its standard ethanol values stay at 0 %
    const bm3Car = (o) => {
        const mem = { rom: 'R4C9L8S02', eth: 10, set: 10, copy: 0, refuse: false }, std = DMEMAP(); std['22550D'] = '62550D00'; std['0152'] = '415200';
        Object.assign(mem, o);
        const car = fakeCar({ 0x18: EGS, 0x12: (key) => {
            if (key.slice(0, 2) !== '23') return mem.refuseStd && /^(22550D|0152)$/.test(key) ? undefined : answers(std)(key);
            if (mem.refuse) return undefined;
            const at = parseInt(key.slice(4, 12), 16), n = parseInt(key.slice(12), 16), marker = Buffer.alloc(0xFF), block = Buffer.alloc(0x400, 0xEE);
            marker.write('BM3_X~|~_#' + mem.rom + '_', 'latin1'); block[0x96] = mem.eth; block[0x140] = mem.copy; block[0x29] = mem.set;
            const from = at >= MARK ? marker.slice(at - MARK, at - MARK + n) : at >= BASE && at + n <= BASE + 0x400 ? block.slice(at - BASE, at - BASE + n) : null;
            return from ? [0x63].concat(Array.from(from)) : undefined;
        } });
        car.mem = mem; return car;
    };
    const ethRig = async (car, dir, platform) => {
        const st = { platform: platform || 'bm3', paused: false }, diag = await new OneAtATime(car.signals, quiet).init(); diag.quiet = true;
        const s = new Sensors({ signals: car.signals, log: quiet, dataDir: dir, spec: { config: SPEC.config } }, diag, { visible: () => true, paused: () => st.paused, platform: () => st.platform });
        s.st = st; s.start(); return s;
    };
    const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wolf-eth-'));
    const memReads = (car) => car.log.filter((l) => /^12:23/.test(l));
    const until = async (f, s) => { for (let i = 0; i < 150 && !f(); i++) { if (s) s.lookAt = 0; await sleep(20); } assert(f(), String(f)); };
    const own = (car) => { memReads(car).forEach((l) => { const at = parseInt(l.slice(7, 15), 16), n = parseInt(l.slice(15), 16); assert(n <= 64 && ((at >= MARK && at + n <= MARK + 255) || (at >= BASE && at + n <= BASE + 0x400)), l); }); assert(car.log.every((l) => /:(22|23|01)/.test(l))); };
    const gauge = (s, v) => { s.setGauge(v); s.gauge.at -= 6000; };

    await t('ethanol, nothing set up: bootmod3 is noticed and its value read, only from its own memory; a change is followed', async () => {
        for (const p of ['off', 'bm3']) {
            const car = bm3Car({ copy: 40, eth: 40 }), s = await ethRig(car, tmp(), p); await until(() => s.read('ethanol').v === 40, s);
            assert.strictEqual(s.read('ethanol').info, null); car.mem.eth = car.mem.copy = 62; s.triedAt.ethanol = 0; await until(() => s.read('ethanol').v === 62); own(car); s.stop();
        }
    });
    await t('ethanol: standard values answered or refused, both end at bootmod3\'s; another build says compare, until the gauge agrees', async () => {
        const car = bm3Car({ copy: 40, eth: 40, refuseStd: true, rom: 'F4C9L8A00' }), s = await ethRig(car, tmp(), 'off'); await until(() => s.read('ethanol').v === 40, s);
        assert(/Compare/.test(s.read('ethanol').info)); gauge(s, 41); await until(() => s.read('ethanol').info === null, s); assert.strictEqual(s.read('ethanol').v, 40); s.stop();
    });
    await t('ethanol: the two known places disagree: no value; the gauge\'s value finds it, kept over a restart', async () => {
        const dir = tmp(), car = bm3Car({ copy: 77 }), s = await ethRig(car, dir); await until(() => s.twoSay, s); await sleep(200); s.lookAt = 0; await sleep(100);
        assert.strictEqual(s.known, false); assert(!s.read('ethanol').live); assert(/Settings/.test(s.read('ethanol').why), s.read('ethanol').why);
        gauge(s, 10); await until(() => s.finder.s.candidates, s); assert(/Searching/.test(s.read('ethanol').why)); let n = 0;
        await until(() => { car.mem.eth = 10 + (n++ >> 2) % 2; return s.finder.s.found; }, s); assert.strictEqual(s.finder.s.found.address, BASE + 0x96);
        await until(() => s.read('ethanol').live, s); s.stop(); own(car);
        car.mem.eth = 55; const again = await ethRig(car, dir); await until(() => again.read('ethanol').v === 55, again);
        gauge(again, 10); await until(() => !again.finder.s.found && !again.gauge, again); again.setGauge(0); assert.strictEqual(again.finder.s.candidates, null); again.stop();
    });
    await t('ethanol: a search that found nothing starts again with the next gauge value', async () => {
        const car = bm3Car({ copy: 77 }), s = await ethRig(car, tmp()); await until(() => s.tune, s); gauge(s, 60); await until(() => s.finder.s.candidates, s); assert.strictEqual(s.finder.s.candidates.length, 0);
        assert(/set gauge again/.test(s.read('ethanol').why)); gauge(s, 10); await until(() => (s.finder.s.candidates || []).length > 0, s); s.stop();
    });
    await t('ethanol: another build after an update: the old place is not read', async () => {
        const dir = tmp(), car = bm3Car({ copy: 77 }), s = await ethRig(car, dir); await until(() => s.tune, s); gauge(s, 10); await until(() => s.finder.s.candidates, s); s.finder.pick('150:u8'); assert(s.finder.s.found); s.stop();
        car.mem.rom = 'F4C9L8A00'; const n = await ethRig(car, dir); await until(() => n.tune, n); assert(!n.finder.s.found); assert(!n.eth.sources.some((x) => x.ram)); n.stop();
    });
    await t('ethanol: no bootmod3, an unknown build, memory refused: said why', async () => {
        for (const [o, p, say] of [[{ refuse: true }, 'bm3', /refuses/], [{ rom: '' }, 'bm3', /No bootmod3/], [{ rom: 'ZZZZZZZZZ' }, 'off', /build not known/], [{ refuse: true }, 'off', /0 %/], [{ refuse: true, refuseStd: true }, 'off', /NRC 31/]]) {
            const s = await ethRig(bm3Car(o), tmp(), p); await until(() => s.tune, s); if (o.refuseStd) s.fails.ethanol = 3;
            assert(say.test(s.read('ethanol').why), s.read('ethanol').why); s.stop();
        }
    });
    await t('ethanol: a filled standard value is enough on every tune, and MHD\'s memory is never read', async () => {
        for (const p of ['mhd', 'off', 'bm3']) { const car = fakeCar({ 0x12: answers(DMEMAP()), 0x18: EGS }), s = await ethRig(car, tmp(), p); await until(() => s.read('ethanol').live); s.lookAt = 0; await sleep(300);
            assert(Math.abs(s.read('ethanol').v - 37.6) < 0.1); assert.strictEqual(memReads(car).length, 0); s.stop(); }
        const car = bm3Car({ refuseStd: true }), s = await ethRig(car, tmp(), 'mhd'); s.fails.ethanol = 2; await until(() => /NRC 31/.test(s.read('ethanol').why), s); assert.strictEqual(memReads(car).length, 0); s.stop();
    });

    // MHD: the software list, and 1 KB with the sensor's value and the one in use (a float and a byte), a setting and the map
    const mhdCar = (sw, m) => { const std = DMEMAP(); delete std['22550D']; delete std['0152'];
        std['22F101'] = '62F101' + '00'.repeat(17) + '08' + '0000' + sw + '010203' + '0D00001234010203';
        const car = fakeCar({ 0x18: EGS, 0x12: (key) => { if (key.slice(0, 2) !== '23') return answers(std)(key);
            const at = parseInt(key.slice(4, 12), 16) - 0xB0006000, n = parseInt(key.slice(12), 16), b = Buffer.alloc(0x400, 0xEE);
            b.writeFloatLE(m.eth, 0x120); b[0x200] = Math.round(m.eth); b[0x40] = 40; b[0xFD] = 2;
            return key.slice(2, 4) === '24' && at >= 0 && at + n <= 0x400 ? [0x63].concat(Array.from(b.slice(at, at + n))) : undefined; } }); return car; };
    await t('ethanol, MHD: nothing read from memory until the gauge is set; found when it moves, or after a fill-up; kept', async () => {
        const m = { eth: 40.2 }, dir = tmp(), car = mhdCar('5C64', m), s = await ethRig(car, dir, 'mhd'); await until(() => s.tune, s); s.lookAt = 0; await sleep(100); s.fails.ethanol = 3;
        assert.strictEqual(memReads(car).length, 0); assert(/Settings/.test(s.read('ethanol').why), s.read('ethanol').why);
        gauge(s, 40); await until(() => s.finder.s.candidates, s); assert(/Searching/.test(s.read('ethanol').why)); assert(!s.finder.s.found);
        m.eth = 61.7; gauge(s, 62); await until(() => s.finder.s.found, s); await until(() => s.read('ethanol').live, s); assert(Math.abs(s.read('ethanol').v - 62) < 1); s.stop();
        assert(memReads(car).every((l) => /^12:2324B00060|^12:2324B00061|^12:2324B00062|^12:2324B00063/.test(l))); assert(car.log.every((l) => /:(22|23|01)/.test(l)));
        m.eth = 30.4; const n = await ethRig(car, dir, 'mhd'); await until(() => n.read('ethanol').live, n); assert(Math.abs(n.read('ethanol').v - 30) < 1); n.stop();
        const w = { eth: 40.2 }, x = await ethRig(mhdCar('5D55', w), tmp(), 'mhd'); await until(() => x.tune, x); gauge(x, 40); await until(() => x.finder.s.candidates, x); let i = 0;
        await until(() => { w.eth = 40 + ((i++ >> 2) % 2) * 0.8; return x.finder.s.found; }, x); x.stop();
    });
    await t('ethanol, no tune picked: DME software MHD is known for is searched too, once the gauge is set; other software is said', async () => {
        const m = { eth: 40.2 }, car = mhdCar('5C64', m), s = await ethRig(car, tmp(), 'off'); await until(() => s.tune, s); s.lookAt = 0; await sleep(100); s.fails.ethanol = 3;
        const ram = () => memReads(car).filter((l) => /^12:2324/.test(l)); assert(s.tune.mhd); assert.strictEqual(ram().length, 0); assert(/NRC 31/.test(s.read('ethanol').why), s.read('ethanol').why);
        gauge(s, 40); await until(() => s.finder.s.candidates, s); assert(/Searching/.test(s.read('ethanol').why)); await until(() => s.finder.reads >= 30, s); assert(/tap here/.test(s.read('ethanol').why), s.read('ethanol').why);
        m.eth = 61.7; gauge(s, 62); await until(() => s.read('ethanol').live, s); assert(Math.abs(s.read('ethanol').v - 62) < 1); s.setGauge(0); assert(!s.finders.mhd.s.found); s.stop();
        const x = await ethRig(mhdCar('5B31', { eth: 40 }), tmp(), 'off'); await until(() => x.tune, x); x.setGauge(40); x.fails.ethanol = 3; assert(/5B31 not known/.test(x.read('ethanol').why), x.read('ethanol').why); x.stop();
    });
    await t('ethanol check page: the 1 KB is read only while it is open, also on other software with MHD picked; what fits is marked', async () => {
        for (const sw of ['5C64', '5B31']) {
            const car = mhdCar(sw, { eth: 40 }), s = await ethRig(car, tmp(), 'mhd'); await until(() => s.tune, s); await sleep(150); assert.strictEqual(memReads(car).length, 0);
            s.setCheck(true); await until(() => s.checkView(40).bytes); const v = s.checkView(40);
            assert.strictEqual(v.bytes.length, 1024); assert.strictEqual(v.base, '0xB0006000'); assert(v.hits[0x200] && v.hits[0x120] && !v.hits[0xFD]); assert(v.lines[0].indexOf(sw) >= 0 && /NRC 31/.test(v.lines[0]), v.lines[0]);
            s.setCheck(false); const n = memReads(car).length; await sleep(200); assert.strictEqual(memReads(car).length, n); assert(car.log.every((l) => /:(22|23|01)/.test(l))); s.stop();
        }
        const s = await ethRig(fakeCar({ 0x12: answers(DMEMAP()), 0x18: EGS }), tmp(), 'off'); s.setCheck(true); assert(s.checkView(0).wait); s.stop();
    });
    await t('ethanol, MHD on other DME software: said, nothing read', async () => {
        const car = mhdCar('5B31', { eth: 40 }), s = await ethRig(car, tmp(), 'mhd'); await until(() => s.tune, s); gauge(s, 40); s.lookAt = 0; await sleep(200);
        s.fails.ethanol = 3; assert(/5B31 not known/.test(s.read('ethanol').why), s.read('ethanol').why); assert.strictEqual(memReads(car).length, 0); s.stop();
    });

    /* ---------- faults ---------- */
    const faultRig = async (units, standing) => {
        const car = fakeCar(units), diag = await new OneAtATime(car.signals, quiet).init(), busy = [];
        const f = new Faults({ diag, log: quiet, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wolf-')), all: () => false, demo: () => false, standing: () => standing.v, onBusy: (b) => busy.push(b), changed() {} });
        const fun = diag.functional.bind(diag); diag.functional = (a, b, o) => fun(a, b, Object.assign({}, o, { idleMs: 60 }));
        return { car, f, busy };
    };
    await t('scan: units, codes, texts; the last one is kept when nobody answers', async () => {
        const units = { 0x12: answers({ '19020C': '59020C102A5A09', '22F150': '62F1500F26E8' }), 0x40: answers({ '19020C': '59020C' }) }, x = await faultRig(units, { v: true });
        await x.f.scan();
        assert.strictEqual(x.f.last.ecus.length, 2); assert.strictEqual(x.f.list()[0].code, '102A5A'); assert(x.f.text(0x12, '102A5A').length > 10, 'text'); assert.deepStrictEqual(x.busy, [true, false]);
        delete units[0x12]; delete units[0x40]; await x.f.scan(); assert(x.f.bad); assert.strictEqual(x.f.list().length, 1);
    });
    await t('clear: only standing still, only on the second press', async () => {
        const st = { v: false }, x = await faultRig({ 0x12: answers({ '19020C': '59020C102A5A09', '22F150': '62F1500F26E8', '14FFFFFF': '54' }) }, st);
        await x.f.scan(); const sent = () => x.car.log.filter((l) => /:14/.test(l)).length;
        x.f.clear(); x.f.clear(); await sleep(50); assert.strictEqual(sent(), 0); assert(/standing/.test(x.f.msg));
        st.v = true; x.f.clear(); await sleep(50); assert.strictEqual(sent(), 0); await x.f.clear(); assert.strictEqual(sent(), 1); assert(/Still present: 1/.test(x.f.msg));
    });

    /* ---------- the valve ---------- */
    await t('valve: disarmed sends nothing; armed sends the platform\'s own command, over the shared link', async () => {
        for (const [arm, tuner, want] of [['off', 'off', []], ['on', 'off', ['2F60FD0303E8', '2F60FD032328', '2F60FD00']], ['on', 'bm3', ['2F60FD0303E8', '2F60FD032328', '2F60FD00']], ['on', 'mhd', ['2F0201', '2F0202', '2F0200']]]) {
            const flap = { '22F150': '62F1500F26E8', '2262FD': '6262FD03E8', '2264FD': '6264FD00' };
            ['2F60FD0303E8', '2F60FD032328', '2F60FD00', '2F0201', '2F0202', '2F0200'].forEach((k) => { flap[k] = '6F' + k.slice(2); });
            const car = fakeCar({ 0x12: answers(flap) }), diag = await new OneAtATime(car.signals, quiet).init(), set = { arm, tuner };
            const c = new Controller({ log: quiet, signals: car.signals, diag, settings: { get: (k) => set[k] }, spec: SPEC });
            await c.start(); assert.strictEqual(c.link.diag, diag);
            for (const m of ['OPEN', 'CLOSED', 'OEM']) { await c.setMode(m); assert.strictEqual(c.state.accepted, true, arm + tuner + m + c.state.error); }
            assert.deepStrictEqual(car.log.filter((l) => /^12:2F/.test(l)).map((l) => l.slice(3)), want, arm + ' ' + tuner);
        }
    });

    /* ---------- map, Max Cooling, xDrive over the shared link ---------- */
    const { TuneControl } = require(path.join(APP, 'tune')), { XDriveControl } = require(path.join(APP, 'xdrive'));
    const linkOf = async (car) => {
        const diag = await new OneAtATime(car.signals, quiet).init();
        const c = new Controller({ log: quiet, signals: car.signals, diag, settings: { get: () => 'off' }, spec: SPEC }); await c.start();
        return { diag, link: c.link };
    };
    const writes = (car) => car.log.filter((l) => /:(2F|2E|3D|3E)/.test(l));
    await t('map and Max Cooling: nothing with Stock / other; MHD\'s commands with MHD; cooling on only with the engine running', async () => {
        const map = { '22F150': '62F1500F2670', '2F0102': '6F0102', '2F0301': '6F0301', '2F0300': '6F0300' };
        for (const tuner of ['off', 'mhd']) {
            const car = fakeCar({ 0x12: answers(map) }), { link } = await linkOf(car); let rpm = null;
            const x = new TuneControl({ log: quiet, spec: SPEC, settings: { get: () => tuner } }, { rpm: () => rpm });
            const n = car.log.length; await x.start(link); assert.strictEqual(car.log.length, n);
            await x.setMap(3); await x.setCooling(true); assert.strictEqual(x.cooling, null); assert(/Start the engine|Not available/.test(x.note));
            rpm = 800; await x.setCooling(true); await x.setCooling(false);
            assert.deepStrictEqual(writes(car), tuner === 'off' ? [] : ['12:2F0102', '12:2F0301', '12:2F0300'], tuner);
            assert.strictEqual(x.map, tuner === 'off' ? null : 3);
        }
    });
    await t('map: not sent to an engine with two engine units, nor with a bootmod3 ROM that is not known', async () => {
        const twin = fakeCar({ 0x12: answers({ '22F150': '62F1500F2670', '2F0102': '6F0102' }), 0x13: answers({}) }), a = await linkOf(twin);
        const x = new TuneControl({ log: quiet, spec: SPEC, settings: { get: () => 'mhd' } }); await x.start(a.link); await x.setMap(3);
        assert.deepStrictEqual(writes(twin), []); assert(/two engine units/.test(x.note), x.note);
        const odd = fakeCar({ 0x12: answers({ '22F150': '62F1500F2670' }) }), b = await linkOf(odd);
        const y = new TuneControl({ log: quiet, spec: SPEC, settings: { get: () => 'bm3' } }); await y.start(b.link); await y.setMap(2);
        assert.deepStrictEqual(writes(odd), []); assert.strictEqual(y.map, null); assert.strictEqual(y.noteType, 'warn');
    });
    await t('xDrive: off sends nothing; on: two presses, engine off, standing, in P', async () => {
        const units = () => ({ 0x12: answers({}), 0x29: answers({ '22F150': '62F1500F2510', '22DBE1': '62DBE101', '2EDBE100': '6EDBE1' }), 0x19: answers({ '22F150': '62F1500F2180', '22DB32': '62DB320000002000000 0E8'.replace(' ', '') }) });
        let live = { demo: false, rpm: 0, condition: 7, speed: 0, stage: 'P' }, on = 'off';
        const car = fakeCar(units()), { link } = await linkOf(car), n = car.log.length;
        const x = new XDriveControl({ log: quiet, spec: SPEC, settings: { get: () => on } }, { data: () => live });
        await x.start(link); x.tick(); await x.requestOff(); await x.requestOff(); assert.strictEqual(car.log.length, n);
        on = 'on'; await x.refresh();
        for (const bad of [{ speed: 5 }, { speed: null }, { stage: 'D' }, { condition: 10, rpm: 800 }, { condition: 5 }]) { const ok = live; live = Object.assign({}, ok, bad); await x.requestOff(); await x.requestOff(); live = ok; assert.deepStrictEqual(writes(car), [], JSON.stringify(bad)); }
        await x.requestOff(); assert.deepStrictEqual(writes(car), []); await x.requestOff(); assert.deepStrictEqual(writes(car), ['29:2EDBE100']);
        assert.strictEqual(x.view().mode, 'RWD'); await x.requestOn(); assert.strictEqual(writes(car).length, 1);
        live = Object.assign({}, live, { condition: 5 }); x.watchIgnition(); assert.strictEqual(x.view().mode, 'UNKNOWN');
        assert.strictEqual(car.worst, 1);
    });
    await t('a scan and the other requests take turns', async () => {
        const car = fakeCar({ 0x12: answers({ '19020C': '59020C', '22F40F': '62F40F50' }) }), { diag } = await linkOf(car), order = [];
        const a = diag.functional(0x19, [2, 0x0C], { idleMs: 60 }).then(() => order.push('scan')), b = diag.physical(0x12, 0x22, [0xF4, 0x0F], 500, (u) => u[0] === 0x62).then((r) => order.push(r ? 'read' : 'none'));
        await Promise.all([a, b]); assert.deepStrictEqual(order, ['scan', 'read']);
    });

    /* ---------- the PIN and the Cancel key ---------- */
    await t('PIN: chosen twice, asked again after leaving, turning it off needs it, blocked after 5 wrong ones', () => {
        const { PinLock } = require(path.join(APP, 'pin')), set = { mapPin: true, mapPinCode: {} }; let now = 1e6;
        const p = new PinLock({ get: (k) => set[k], set: (k, v) => { set[k] = v; }, now: () => now }), type = (s) => s.split('').forEach((d) => p.digit(Number(d)));
        assert(p.locked()); type('1234'); assert(p.locked()); type('1234'); assert(!p.locked()); assert(!/1234/.test(JSON.stringify(set)));
        p.lock(); assert(p.locked()); set.mapPin = false; p.settingChanged('mapPin', false); assert(set.mapPin && p.locked()); p.lock();
        for (let i = 0; i < 5; i++) type('9999'); type('1234'); assert(p.locked()); now += 61000; type('1234'); assert(!p.locked());
    });
    const { CancelHold } = require(path.join(APP, 'cancel_hold')), { WheelLink } = require(path.join(APP, 'wheel_link'));
    const wheelRig = async (mode, bdc) => {
        const st = { key: 0, now: 1e6, fired: [], window: true, ignition: true, quiet: false }, bytes = () => '62E4B4' + Array.from({ length: 18 }, (_, i) => (i === 5 && st.key ? '01' : '00')).join('');
        const car = fakeCar(bdc === null ? {} : { 0x40: answers({ '22F150': '62F1500F2480', '22E4B4': bytes }) }), diag = await new OneAtATime(car.signals, quiet).init();
        const h = new CancelHold({ log: quiet, settings: { get: (k) => (k === 'xdriveWheel' ? mode : k === 'xdriveWheelHold' ? '2' : undefined), set() {}, onChange() {} } }, {
            now: () => st.now, link: new WheelLink(diag, { now: () => st.now, onGap: () => { h.downAt = 0; } }),
            fire: () => st.fired.push('xdrive'), fireFlap: () => st.fired.push('flap'), armed: () => true, window: () => st.window, flapWindow: () => st.ignition, quiet: () => st.quiet });
        st.poll = async (n, ms) => { for (let i = 0; i < n; i++) { st.now += ms || 250; await h.poll(); } await sleep(1); }; st.car = car; st.h = h;
        await st.poll(3); return st;
    };
    await t('Cancel held: the valve once per hold; a short press does nothing; only reads are sent', async () => {
        const s = await wheelRig('flap'); s.key = 1; await s.poll(4); s.key = 0; await s.poll(2); assert.deepStrictEqual(s.fired, []);
        s.key = 1; await s.poll(20); assert.deepStrictEqual(s.fired, ['flap']); s.key = 0; await s.poll(14); s.key = 1; await s.poll(10); assert.strictEqual(s.fired.length, 2);
        assert(s.car.log.every((l) => /^40:22/.test(l)));
    });
    await t('Cancel: two short presses around a pause of the reading are not one hold', async () => {
        const s = await wheelRig('flap'); s.key = 1; await s.poll(2); s.quiet = true; await s.poll(40); s.quiet = false; await s.poll(3); assert.deepStrictEqual(s.fired, []);
    });
    await t('Cancel for xDrive: not read while moving; off, or with the ignition off, nothing is read; a silent unit is left alone', async () => {
        const s = await wheelRig('on'); s.window = false; const n = s.car.log.length; s.key = 1; await s.poll(20); assert.strictEqual(s.car.log.length, n); assert.deepStrictEqual(s.fired, []);
        const off = await wheelRig('off'); await off.poll(5); assert.strictEqual(off.car.log.length, 0);
        const f = await wheelRig('flap'); f.ignition = false; const m = f.car.log.length; await f.poll(5); assert.strictEqual(f.car.log.length, m);
        const dead = await wheelRig('flap', null); const d = dead.car.log.length; await dead.poll(4); assert(dead.car.log.length - d <= 1, 'asked ' + (dead.car.log.length - d));
    });
    /* ---------- the tyres and the warm-up ---------- */
    const { Tyres } = require(path.join(APP, 'tyres')), TP = 'de.bmw.infotainment.vehicle.TPMS';
    const four = (n, a) => { const o = {}; ['FL', 'FR', 'RL', 'RR'].forEach((w, i) => { o[n + w + 'H'] = a[i]; }); return o; };
    const block = (pos, mbar, deg, silent) => { const b = Buffer.alloc(24); b.writeUInt32BE(77 + pos, 0); b[4] = pos; b.writeUInt16BE(mbar, 5); b[7] = deg + 50; b.writeUInt16BE(2500, 8); b[20] = silent || 0; return b.toString('hex').toUpperCase(); };
    const tyreRig = async (table) => {
        const st = { now: 1e6, active: true, awake: true }, car = fakeCar(table ? { 0x29: answers(table) } : {}), diag = await new OneAtATime(car.signals, quiet).init();
        st.y = new Tyres({ signals: car.signals, log: quiet }, diag, { now: () => st.now, active: () => st.active, awake: () => st.awake, shown: () => true }).start(); st.y.stop(); st.car = car;
        st.run = async (n) => { for (let i = 0; i < n; i++) { st.now += 1600; await st.y.tick(); } }; return st;
    };
    await t('tyres: bar, psi with deg F, kPa and no data from the car\'s signal', async () => {
        const near = (a, b) => assert(Math.abs(a - b) < 0.03, a + ' / ' + b);
        let s = await tyreRig(); s.car.feed(TP, 'statusTyrePressure', four('actualValuePressureTyre', [23, 24, 65535, 0])); s.car.feed(TP, 'statusTyreTemperature', four('actualValueTemperatureTyre', [60, 65535, 70, 295]));
        near(s.y.read('P', 'FL').v, 2.3); assert(!s.y.read('P', 'RL').live && !s.y.read('P', 'RR').live); assert.strictEqual(s.y.read('T', 'FL').v, 20); assert(!s.y.read('T', 'FR').live && !s.y.read('T', 'RR').live);
        s.now += 50000; assert(!s.y.read('P', 'FL').live);
        s = await tyreRig(); s.y.units({ unitOfMeasurementAirPressure: 3, unitOfMeasurementTemperature: 2 }); s.car.feed(TP, 'statusTyrePressure', four('actualValuePressureTyre', [350, 60, 350, 350])); s.car.feed(TP, 'statusTyreTemperature', four('actualValueTemperatureTyre', [122, 122, 122, 122]));
        near(s.y.read('P', 'FL').v, 2.41); assert(!s.y.read('P', 'FR').live); near(s.y.read('T', 'FL').v, 27.78);
        s = await tyreRig(); s.car.feed(TP, 'statusTyrePressure', four('actualValuePressureTyre', [2400, 2400, 2400, 2400])); near(s.y.read('P', 'RR').v, 2.4);
    });
    await t('tyres: a wheel that goes flat is read as flat; a 0 after a new start is not', async () => {
        const s = await tyreRig(), put = (v) => s.car.feed(TP, 'statusTyrePressure', four('actualValuePressureTyre', [v, 24, 24, 24]));
        put(24); put(1); assert(s.y.read('P', 'FL').live && s.y.read('P', 'FL').v < 0.2); s.awake = false; await s.y.tick(); assert(!s.y.read('P', 'FL').live); s.awake = true; s.now += 60000; put(0); assert(!s.y.read('P', 'FL').live);
    });
    await t('tyres: from the stability control by its own wheel position; only reads; not while paused; silent sensors left out', async () => {
        const s = await tyreRig({ '22DC98': '62DC98' + block(3, 2600, 37), '22DC99': '62DC99' + block(0, 2300, 34), '22DC9A': '62DC9A' + block(1, 2400, 35, 100), '22DC9B': '62DC9B' + block(255, 2200, 38) });
        s.active = false; await s.run(12); assert.strictEqual(s.car.log.length, 0); s.active = true; await s.run(8);
        assert.strictEqual(s.y.read('P', 'RR').v, 2.6); assert.strictEqual(s.y.read('T', 'FL').v, 34); assert.strictEqual(s.y.target('FL'), 2.5); assert(!s.y.read('P', 'FR').live && !s.y.read('P', 'RL').live);
        assert(s.car.log.every((l) => /^29:22DC9[89AB]$/.test(l)));
        const d = await tyreRig({ '22DC98': '62DC98' + block(0, 2600, 37), '22DC99': '62DC99' + block(0, 2300, 34) }); await d.run(14); assert(!d.y.read('P', 'FL').live);
        const none = await tyreRig({}); await none.run(60); assert(none.car.log.length < 9, 'asked ' + none.car.log.length);
    });
    await t('warm-up: the time left from the measured rise; engine off, not rising, no data and ready', () => {
        const { Warmup } = require(path.join(APP, 'warmup')); let now = 1e6; const w = new Warmup(() => now), car = { rpm: 2000, speed: 60 };
        assert(w.part('oilTemp', 40, 80, car).est); for (let i = 0; i <= 36; i++) { w.sample({ oilTemp: 40 + i / 2, coolant: 50, trans: null }); now += 5000; }
        const p = w.part('oilTemp', 58, 80, car); assert(!p.est && Math.abs(p.min - 22 / 6) < 0.1, p.min);
        assert.strictEqual(w.part('coolant', 50, 80, car).state, 'stalled'); assert.strictEqual(w.part('oilTemp', 50, 80, { rpm: 0 }).state, 'off');
        const R = { state: 'ready' }, N = { state: 'none' }; assert.strictEqual(w.verdict({ oilTemp: R, coolant: R, trans: R }).kind, 'ready'); assert.strictEqual(w.verdict({ oilTemp: R, coolant: R, trans: N }).kind, 'unknown'); assert.strictEqual(w.verdict({ oilTemp: p, coolant: R, trans: N }).kind, 'cold');
    });
    await t('app.json: defaults are safe, every default is one of its steps, the badge has cells', () => {
        const s = {}; SPEC.settings.forEach((x) => { s[x.key] = x; if (x.type === 'number') assert(x.steps.indexOf(x.default) >= 0, x.key); if (x.type === 'choice') assert(x.options.some((o) => o[0] === x.default), x.key); });
        assert.deepStrictEqual([s.arm.default, s.demo.default, s.tuner.default, s.xdrive.default, s.xdriveWheel.default], ['off', 'off', 'off', 'off', 'off']); assert(!SPEC.autostart);
        assert.deepStrictEqual(s.tuner.options.map((o) => o[0]), ['off', 'mhd', 'bm3']);
    });
    console.log(failed ? failed + ' FAILED' : 'all passed');
    process.exit(failed ? 1 : 0);
})();
