'use strict';
/**
 * Wolf Monitor - boost, oil pressure, intake air, transmission, coolant and oil temperature and ethanol with limits the
 * driver sets (red and flashing past them), the exhaust valve, and the fault memory. After M Vitals, Engine Config, Flex
 * Fuel and Fault Scanner of idrive7-apps (MIT, see LICENSE).
 *
 *   sensors.js   reads the values           alarms.js   limits, amber, red, acknowledge
 *   faults.js    scans and clears           controller.js, auto.js ...   the exhaust valve, as in Engine Config
 *   tune.js      engine map, Max Cooling    xdrive.js   xDrive off / on: both unchanged from Engine Config
 *   tyres.js     the wheels                 warmup.js   warm or not, and in how many minutes
 *   ui.js        the pages                  logo_img.js   the logo
 *
 *   ethanol.js, bm3find.js   the ethanol content, and where bootmod3 keeps it: unchanged from Flex Fuel
 *   pin.js       the map's PIN              cancel_hold.js, wheel_link.js   the Cancel key held: valve or xDrive
 *
 * All of them share one diagnostic link, one request at a time. Nothing is written to the car but, each on a press: the
 * flap (only with "Exhaust valve control" armed; held and following the driving mode after it), the map and Max Cooling
 * (only with MHD or bootmod3 picked), xDrive (only with its setting on, pressed twice, standing still) and the fault
 * memory's clear (pressed twice, standing still). The values are read while the page shows, and
 * more slowly while the engine runs and another app is on screen: the alarms of that time are listed when it is opened
 * again (an app here cannot put itself on top of another).
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { Canvas } = require('./kit/canvas');
const { watch: watchParked, MAX_KMH } = require('./kit/parked');
const UI = require('./ui');
const { Sensors, OneAtATime, KEYS } = require('./sensors');
const { Alarms, oilLimit } = require('./alarms');
const { Faults, statusInfo, hex } = require('./faults');
const { Demo } = require('./demo');
const { Controller, REFRESH_KEYS } = require('./controller');
const { AutoFlap } = require('./auto');
const { TuneControl } = require('./tune');
const { XDriveControl } = require('./xdrive');
const Car = require('./kit/car');
const { PinLock } = require('./pin');
const { CancelHold } = require('./cancel_hold');
const { WheelLink } = require('./wheel_link');
const { Tyres, WHEELS, NAMES } = require('./tyres');
const { Warmup, PARTS } = require('./warmup');
const { rescan, EVERY_MS: RESCAN_MS } = require('./rescan');

const PSI = 14.5038;
const SPLASH_MS = 2000;                      // the full logo, once as the app opens; never over an alarm
const SPLASH_WAIT_MS = 1500;
const TICK_MS = 100, MHD_READ_MS = 2000;
// margin: amber this close to the limit; hyst: back inside by this much before red ends
const CHANNELS = [
    { key: 'oilPress', name: 'Oil pressure', kind: 'press', margin: 0.3, hyst: 0.1, engine: true },
    { key: 'coolant', name: 'Coolant', kind: 'temp', margin: 5, hyst: 2 },
    { key: 'oilTemp', name: 'Engine oil', kind: 'temp', margin: 8, hyst: 2 },
    { key: 'trans', name: 'Transmission', kind: 'temp', margin: 8, hyst: 2 },
    { key: 'iat', name: 'Intake air', kind: 'temp', margin: 8, hyst: 2 },
    { key: 'boost', name: 'Boost', kind: 'press', margin: 0.1, hyst: 0.05 },
    { key: 'ethanol', name: 'Ethanol', kind: 'pct', margin: 4, hyst: 1 },
].concat(WHEELS.map((w) => ({ key: 'P' + w, wheel: w, name: NAMES[w] + ' tyre pressure', kind: 'press', margin: 0.1, hyst: 0.05 })),
    WHEELS.map((w) => ({ key: 'T' + w, wheel: w, name: NAMES[w] + ' tyre temperature', kind: 'temp', margin: 5, hyst: 2 })));
const WARM = { oilTemp: 'warmOil', coolant: 'warmCoolant', trans: 'warmTrans' };
const [, WARMUP, TYRES, EXHAUST, TUNE, XDRIVE, FAULTS] = UI.TABS.map((x, i) => i);
const PLATFORM = { off: 'Stock / other', mhd: 'MHD', bm3: 'bootmod3' };
const MEANING = { ACTIVE: 'The fault is present right now.', 'WARNING LAMP': 'The unit asks for its warning lamp.', PENDING: 'Seen in this or the last driving cycle, not confirmed yet.',
    STORED: 'Confirmed and stored, not present right now.', HISTORY: 'Was there once, not present now.' };

mgu.run({ async start(ctx) {
    const { ui, settings, log } = ctx;
    const shown = () => !!(ui.isVisible && ui.isVisible('MAIN'));
    const demoOn = () => settings.get('demo') === 'on';
    const demo = new Demo();
    const num = (k) => { const n = Number(settings.get(k)); return n > 0 ? n : null; };
    let tab = 0, loop = null, panicked = false, auto = null;
    const repaint = () => { if (loop && loop.kick) loop.kick(); };

    const diag = new OneAtATime(ctx.signals, log);
    diag.quiet = true;
    const parked = watchParked(ctx, log);

    /* ---------- the fault reader ---------- */
    let detail = null, ethPage = false;
    const scroll = { y: 0, max: 0 };
    const faults = new Faults({
        diag, log, dataDir: ctx.dataDir, all: () => settings.get('scope') === 'all', demo: demoOn, changed: repaint, onBusy: () => {},
        standing: () => parked.speed() !== null && parked.speed() <= MAX_KMH,
    });

    /* ---------- the values and their limits ---------- */
    const sensors = new Sensors(ctx, diag, { visible: shown, paused: () => faults.busy, platform: () => settings.get('tuner'),
        onDriveMode: (raw) => { const p = auto && auto.driveMode(raw); if (p) p.then(repaint); }, onUnits: (v) => tyres.units(v) });
    const tyres = new Tyres(ctx, diag, { active: () => sensors.active(), awake: () => sensors.awake(), shown: () => shown() && tab === TYRES });
    const warmup = new Warmup();
    const alarms = new Alarms(CHANNELS, { early: () => settings.get('early') !== false });
    const peaks = {};
    const rpmNow = () => (demoOn() ? demo.sample().rpm : sensors.rpm());
    const read = (k, w) => { const from = demoOn() ? demo : w ? tyres : sensors; return !w ? from.read(k) : demoOn() ? demo.tyre(k[0], w) : tyres.read(k[0], w); };
    const limits = (k, rpm, w) => {
        if (w) return k[0] === 'P' ? { low: num('tyreMin') } : { high: num('tyreMax') };
        switch (k) {
        case 'oilPress': return { low: oilLimit(rpm || 0, num('oilPressIdle'), num('oilPressHigh')) };
        case 'boost': return { high: num('boostMaxWarn') };
        case 'ethanol': return { low: num('ethMin'), high: num('ethMax') };
        default: return { high: num({ iat: 'iatMax', trans: 'transMax', coolant: 'coolantMax', oilTemp: 'oilTempMax' }[k]) };
        }
    };
    const oilWatched = () => !!(num('oilPressIdle') || num('oilPressHigh'));
    const values = {};
    const judge = () => {
        const rpm = rpmNow();
        alarms.engine(rpm);
        CHANNELS.forEach((c) => {
            const r = read(c.key, c.wheel), lim = limits(c.key, rpm, c.wheel);
            alarms.update(c.key, r, lim, c.engine);
            values[c.key] = r; r.lim = lim;
            if (r.live && !r.note && (peaks[c.key] === undefined || r.v > peaks[c.key])) peaks[c.key] = r.v;
        });
        if (shown()) alarms.seeing();
        const v = {};
        PARTS.forEach((k) => { v[k] = values[k].live ? values[k].v : null; });
        warmup.sample(v);
    };
    // a change of the data shown (demo on / off): nothing of the one counts for the other
    const forget = () => { Object.keys(peaks).forEach((k) => delete peaks[k]); warmup.reset(); alarms.events.length = 0; CHANNELS.forEach((c) => alarms.update(c.key, null, null)); };

    /* ---------- the exhaust valve (as Engine Config wires it) ---------- */
    const controller = new Controller(Object.assign(Object.create(ctx), { diag }));
    // live values only, never the demo drive (Car is there for the selector: its other fields are watched already)
    const selector = new Car(ctx, ['gear']);
    const car = { data: () => ({ demo: false, rpm: sensors.rpm(), condition: sensors.condition, speed: parked.speed(), stage: selector.live.stage }) };
    const tune = new TuneControl(ctx, { rpm: () => sensors.rpm() });
    const xdrive = new XDriveControl(ctx, car);
    const pin = new PinLock({ get: (k) => settings.get(k), set: (k, v) => settings.set(k, v) });
    // the cruise control's Cancel key held: the valve (ignition on) or xDrive (standing still, its setting on)
    const ignitionOn = () => sensors.condition >= 7, blocked = () => panicked || faults.busy;
    const hold = new CancelHold(ctx, {
        link: new WheelLink(diag, { onGap: () => { hold.downAt = 0; } }),
        fire: () => (blocked() ? null : xdrive.triggerToggle().then(repaint)), fireFlap: () => (blocked() ? null : auto.toggle().then(repaint)),
        armed: () => xdrive.enabled, window: () => xdrive.wheelWindow(), flapWindow: ignitionOn, quiet: () => faults.busy || xdrive.busy,
    });
    const wheelLine = (mode) => {
        const w = hold.view();
        if (w.mode !== mode && w.mode !== 'learn') return null;
        return { text: /^Cancel not learned/.test(w.text) ? 'Cancel key not known yet: choose Learn in Settings' : w.text, warn: w.mode === 'learn' };
    };
    let tuneAsked = 'map';                       // whose answer tune's line is about
    auto = new AutoFlap({
        controller, log, get: (k) => settings.get(k), set: (k, v) => settings.set(k, v), onChange: repaint, ready: () => !panicked,
        rpm: () => sensors.rpm(), ignitionOn: () => sensors.condition >= 7, ignitionOff: () => sensors.condition < 7,
    });
    const repick = controller.repick.bind(controller);
    controller.repick = async () => { const s = await repick(); await auto.dmeRead(s.confirmed); return s; };
    const setMode = controller.setMode.bind(controller);
    controller.setMode = (m) => (panicked && m !== 'OEM' ? Promise.resolve(controller.state) : setMode(m));
    if (ctx.onPanic) {
        ctx.onPanic((on) => {
            panicked = on;
            if (on && (controller.state.requested !== 'OEM' || ['OPEN', 'CLOSED'].indexOf(controller.state.confirmed) >= 0)) setMode('OEM').then(repaint).catch((e) => log.error('stop all', e));
            repaint();
        });
    }
    let angle = 0.18, nextRead = 0;
    const flapView = () => {
        const v = controller.view(), want = auto.desired, s = v.confirmed !== 'UNKNOWN' ? v.confirmed : want;
        const to = s === 'OPEN' ? 1 : s === 'CLOSED' ? 0 : s === 'OEM' ? 0.18 : 0.5;
        angle += (to - angle) * 0.25;
        const n = auto.note(), taken = v.accepted === true, asked = v.accepted !== null;
        const status = v.simulated ? 'Simulated - nothing is sent. Arm it in Settings'
            : v.blocked ? 'Not available: ' + v.pickReason
                : v.busy ? 'Sending...' : v.confirmed !== 'UNKNOWN' ? 'Read back from the car'
                    : v.error ? v.error : !asked ? 'Ready - nothing sent yet' : taken ? 'Accepted by the car, position not read back' : 'No answer from the car';
        return { angle, simulated: v.simulated, busy: v.busy, selected: auto.selected(), word: { OPEN: 'Open', CLOSED: 'Closed', OEM: 'OEM' }[s] || 'Unknown',
            status, bad: !v.simulated && !v.busy && (v.blocked || !!v.error || (asked && !taken)), platform: PLATFORM[settings.get('tuner')] || PLATFORM.off, note: n && n.text, noteWarn: n && n.warn };
    };

    /* ---------- what the pages show ---------- */
    const tempUnit = () => (settings.get('tempUnit') === 'f' ? '°F' : '°C');
    const fix = (kind, x) => {
        if (typeof x !== 'number') return null;
        if (kind === 'temp') return settings.get('tempUnit') === 'f' ? x * 1.8 + 32 : x;
        return kind === 'press' && settings.get('pressUnit') === 'psi' ? x * PSI : x;
    };
    const decimals = (kind) => (kind === 'press' && settings.get('pressUnit') !== 'psi' ? 1 : 0);
    const unitOf = (kind) => (kind === 'temp' ? tempUnit() : kind === 'press' ? (settings.get('pressUnit') === 'psi' ? 'psi' : 'bar') : '%');
    const show = (c, x) => (typeof x === 'number' ? fix(c.kind, x).toFixed(decimals(c.kind)) : '--');
    const showU = (c, x) => show(c, x) + ' ' + unitOf(c.kind);

    function valueView(c) {
        const r = values[c.key] || { v: null, live: false, why: 'Waiting for data' }, level = alarms.level(c.key), lim = r.lim || {};
        const v = r.live ? r.v : null;
        const lims = [lim.low != null && 'Min ' + show(c, lim.low), lim.high != null && 'Max ' + show(c, lim.high)].filter(Boolean).join(', ');
        let sub = r.live ? r.info || (lims ? lims + ' ' + unitOf(c.kind) : 'No limit set') : r.why || 'No data';
        if (c.engine && r.live && r.note && level !== 'alarm') sub = r.note;
        if (c.engine && level === 'idle') sub = alarms.running ? 'Engine starting' : rpmNow() === null ? 'No engine speed - not judged' : 'Engine off - not judged';
        const pk = peaks[c.key] === undefined ? null : 'Highest ' + show(c, peaks[c.key]);
        const o = { key: c.key, name: c.name, level: level === 'ok' && r.note ? 'nodata' : level, doubt: !!r.note, v: fix(c.kind, v), unit: unitOf(c.kind), decimals: decimals(c.kind), sub, peak: pk };
        if (c.kind === 'temp' && r.live && pk) o.sub += ' · ' + pk.toLowerCase();
        const psi = settings.get('pressUnit') === 'psi';
        if (c.key === 'boost') {
            const m = settings.get('boostMax') || '2.5';
            o.max = psi ? { '2.0': 30, 2.5: 35, '3.0': 45, 3.5: 50 }[m] || 35 : Number(m);
            o.ticks = psi ? o.max / 5 : o.max * 4; o.tickDecimals = psi ? 0 : 1;
        }
        if (c.key === 'oilPress') { o.max = psi ? 120 : 8; o.ticks = 8; o.tickDecimals = 0; }
        if (o.max) {
            // the limit on the rim, in steps of 0.1 bar (every new one is a new picture of the dial)
            const at = (x) => Math.round(fix('press', x) * (psi ? 1 : 10)) / (psi ? 1 : 10);
            o.zones = [];
            if (lim.low != null) o.zones.push({ from: 0, to: at(lim.low), color: '#e3141c', tintOnly: true });
            if (lim.high != null && at(lim.high) < o.max) o.zones.push({ from: at(lim.high), to: o.max, color: '#e3141c', tintOnly: true });
        }
        return o;
    }
    const by = (k) => CHANNELS.find((c) => c.key === k);
    const clock = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, '0'); return p(d.getHours()) + ':' + p(d.getMinutes()); };
    const sideWord = (s) => (s === 'low' ? 'too low' : 'too high');

    function stripView() {
        const act = alarms.active(), warn = alarms.warnings(), missed = alarms.missed();
        // (red stays on for a moment after the value is back inside: said so)
        const back = (a) => { const v = values[a.key].v; return typeof v === 'number' && !a.lost && (a.side === 'low' ? v >= a.limit : v <= a.limit); };
        const say = (a) => by(a.key).name + (back(a) ? ' was ' : ' ') + sideWord(a.side) + (back(a) ? ', now ' : ': ') + showU(by(a.key), values[a.key].v) + (a.lost ? ' (no new data)' : '') + ' - limit ' + show(by(a.key), a.limit);
        if (act.length) {
            const a = act.find((x) => !x.acked) || act[0];
            return { kind: 'alarm', text: say(a) + (act.length > 1 ? '   + ' + act.filter((x) => x !== a).map((x) => by(x.key).name).join(', ') : ''), right: a.acked ? 'Acknowledged' : '' };
        }
        if (faults.busy && !demoOn()) return { kind: 'gap', text: 'Warnings are paused while the control units are read' };
        if (warn.length) return { kind: 'warn', text: warn.map((a) => by(a.key).name + ' ' + showU(by(a.key), values[a.key].v) + ' - limit ' + show(by(a.key), a.limit)).join('     ') };
        if (missed) return { kind: 'missed', text: 'While away, at ' + clock(missed.at) + ': ' + by(missed.key).name + ' ' + sideWord(missed.side) + ', ' + showU(by(missed.key), missed.v) + ' - limit ' + show(by(missed.key), missed.limit) };
        if (!demoOn() && !sensors.awake()) return { kind: 'idle', text: 'Ignition off - nothing is read' };
        const watched = CHANNELS.filter((c) => !c.wheel && (['ok', 'nodata', 'idle'].indexOf(alarms.level(c.key)) >= 0 || c.key === 'oilPress' && oilWatched()));
        // the tyres count as one each; their sensors are silent until the car has moved, which is no fault
        const tyre = [['P', 'tyreMin', 'tyre pressures'], ['T', 'tyreMax', 'tyre temperatures']].filter((x) => num(x[1])), tyreLive = tyre.filter((x) => WHEELS.every((w) => values[x[0] + w].live));
        const n = watched.length + tyreLive.length, later = tyre.filter((x) => tyreLive.indexOf(x) < 0).map((x) => x[2]).join(' or ');
        const off = rpmNow() !== null && !alarms.settled;          // engine off or just started: the oil pressure's turn comes
        const blind = watched.filter((c) => (c.engine && alarms.level(c.key) === 'idle' ? !off : !values[c.key].live || values[c.key].note)).map((c) => c.name);
        if (!watched.length && !tyre.length) return { kind: 'gap', text: 'No warning limits set - see Settings, Warning limits' };
        if (blind.length) return { kind: 'gap', text: 'No warning possible for: ' + blind.join(', '), right: n - blind.length + ' of ' + (watched.length + tyre.length) + ' watched' };
        return { kind: 'ok', text: (alarms.running ? 'All watched values are inside your limits' : 'Engine off - oil pressure is judged once it runs') + (later ? ' - no ' + later + ' yet' : ''), right: n + ' watched' };
    }

    /** the Warm-up page */
    function warmView() {
        const f = settings.get('tempUnit') === 'f', rpm = rpmNow(), car = { rpm, speed: demoOn() ? 50 : parked.speed() }, parts = {}, cap = num('coldRev') || 3500;
        const mins = (m) => (m < 1 ? 'under 1 min' : (m < 2 ? 1 : Math.round(m)) + ' min');
        const dials = PARTS.map((k) => {
            const o = valueView(by(k)), goal = Number(settings.get(WARM[k])), r = values[k], p = parts[k] = warmup.part(k, r.live ? r.v : null, goal, car);
            const lim = (r.lim || {}).high, max = f ? 300 : 150, g = Math.round(fix('temp', goal)), top = lim != null ? Math.min(max, Math.round(fix('temp', lim))) : max;
            const say = { none: r.why || 'No data', ready: 'Warm', off: 'Engine off', stalled: 'Not getting warmer', warming: 'Ready in ' + (p.est ? 'about ' : '') + (p.min === undefined ? '' : mins(p.min)) }[p.state];
            return Object.assign(o, { max, ticks: f ? 12 : 10, tickDecimals: 0, state: p.state, sub: say, peak: 'Warm at ' + g + ' ' + tempUnit(),
                zones: [{ from: g, to: Math.max(g, top), color: '#2fd27a', tintOnly: true }].concat(top < max ? [{ from: top, to: max, color: '#e3141c', tintOnly: true }] : []) });
        });
        const v = warmup.verdict(parts), oilCold = parts.oilTemp.state !== 'ready' && parts.oilTemp.state !== 'none';
        return { dials, kind: v.kind, eta: v.min === null ? null : mins(v.min), cap, oilCold, over: oilCold && rpm !== null && rpm > cap, rpm: rpm === null ? null : Math.round(rpm / 10) * 10,
            missing: PARTS.filter((k) => parts[k].state === 'none').map((k) => by(k).name) };
    }
    /** the Tyres page: a wheel's readings and how they stand to the limits and the car's target */
    function tyreView() {
        return WHEELS.map((w) => {
            const p = by('P' + w), d = by('T' + w), rp = values[p.key], rt = values[d.key], goal = demoOn() ? demo.target(w) : tyres.target(w);
            const lv = [alarms.level(p.key), alarms.level(d.key)], under = rp.live && !!goal && rp.v < goal * 0.9;      // (as M Vitals: amber well under the target)
            if (under && lv[0] !== 'alarm') lv[0] = 'warn';
            return { name: NAMES[w], pressure: show(p, rp.live ? rp.v : null), pUnit: unitOf('press'), temp: show(d, rt.live ? rt.v : null), tUnit: tempUnit(), pLevel: lv[0], tLevel: lv[1],
                level: lv.indexOf('alarm') >= 0 ? 'alarm' : lv.indexOf('warn') >= 0 ? 'warn' : rp.live ? 'ok' : 'nodata',
                sub: !rp.live ? rp.why : goal ? 'Target ' + show(p, goal) + ' ' + unitOf('press') : 'No target from the car', under };
        });
    }

    function faultView() {
        const last = faults.last, rows = faults.list().map((d) => {
            const s = statusInfo(d.status);
            return { addr: hex(d.addr), code: d.code, unit: faults.unit(d.addr), text: faults.text(d.addr, d.code), label: s.label, sev: s.sev, meaning: MEANING[s.label] || '' };
        });
        const d = last && new Date(last.at);
        const when = last ? 'Read ' + String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') + '. ' + clock(last.at) + ' · ' + last.ecus.length + ' units answered' + (last.demo ? ' · demo' : '') : 'Ignition on, then Scan';
        return { phase: faults.phase, busy: faults.busy, armed: faults.armed, replies: faults.replies, msg: faults.msg || when, bad: faults.bad, scanned: !!last, rows, detail };
    }
    let faultCache = null, faultKey = '';
    const faultsNow = () => {              // (texts are looked up once a scan, not every frame)
        const key = [faults.phase, faults.msg, faults.replies, faults.armed, faults.last && faults.last.at, detail && detail.code + detail.addr].join('|');
        if (key !== faultKey) { faultKey = key; faultCache = faultView(); }
        return faultCache;
    };

    const press = (m) => () => { if (panicked && m !== 'OEM') return null; const p = auto.press(m); repaint(); return p.then(repaint).catch((e) => log.error('flap', e)); };
    // the map, Max Cooling and xDrive: nothing under Stop all or while the control units are read
    const send = (fn, asked) => () => {
        if (panicked || faults.busy) return null;
        if (asked) tuneAsked = asked;
        const p = fn(); repaint();
        return p.then(repaint).catch((e) => log.error('send', e));
    };
    const act = {
        map: (n) => send(() => (pin.locked() ? Promise.resolve() : tune.setMap(n)), 'map'), cooling: (on) => send(() => tune.setCooling(on), 'cooling'),
        xdriveOff: send(() => xdrive.requestOff()), xdriveOn: send(() => xdrive.requestOn()),
        open: press('OPEN'), close: press('CLOSED'), oem: press('OEM'), drive: press('DRIVE'),
        pinDigit: (n) => () => { pin.digit(n); repaint(); }, pinBack: () => { pin.back(); repaint(); },
        ethanol: () => { ethPage = !ethPage; sensors.setCheck(ethPage); repaint(); },
        splashDone: () => { splashEnd = 0; repaint(); },
        ack: () => { if (alarms.active().length) alarms.ack(); else alarms.dismiss(); repaint(); },
        scan: () => { detail = null; scroll.y = 0; return faults.scan(); },
        clear: () => faults.clear(),
        detail: (d) => { detail = d; repaint(); }, back: () => { detail = null; repaint(); },
    };

    // the logo waits for the GPU renderer: the HMI's own image, shown until that connects, has another size and place, and
    // the logo would jump. Without one it comes after SPLASH_WAIT_MS all the same
    let splashEnd = null, splashFrom = null;
    const splashing = (gpu) => {
        const now = Date.now();
        if (splashFrom === null) splashFrom = now;
        if (alarms.active().length) splashEnd = 0;
        if (splashEnd === null) { if (!gpu && now - splashFrom < SPLASH_WAIT_MS) return 'wait'; splashEnd = now + SPLASH_MS; }
        return now < splashEnd ? 'logo' : null;
    };
    const render = async () => {
        if (!values.boost) judge();
        if ((tab === EXHAUST || tab === TUNE) && !panicked && !faults.busy && sensors.condition >= 7 && Date.now() >= nextRead) {
            nextRead = Date.now() + MHD_READ_MS;           // MHD's own menu changes its flap setting too
            (tab === TUNE ? tune.readMap().then((changed) => changed && repaint()) : controller.readMhd().then((m) => m && auto.observe(m))).catch((e) => log.error('mhd', e));
        }
        if (tab === XDRIVE && !panicked && !faults.busy) {
            const r = xdrive.tick();             // read now and then, only on this page
            if (r) r.then(repaint).catch((e) => log.error('xdrive', e));
        }
        const vv = {};
        CHANNELS.filter((c) => !c.wheel).forEach((c) => { vv[c.key] = valueView(c); });
        const rpm = rpmNow();
        const cv = ctx.canvas(UI.W, UI.H) || new Canvas(UI.W, UI.H);
        const v = { tab, splash: splashing(!!cv.place), demo: demoOn(), strip: stripView(), flashing: alarms.flashing, flashScreen: settings.get('flash') !== 'tile', values: vv,
            worst: alarms.active().length ? 'alarm' : '', rpm: rpm === null ? null : Math.round(rpm / 10) * 10, flap: flapView(), locked: panicked ? 'Stop all is on' : faults.busy ? 'Not while the control units are read' : null,
            tune: Object.assign(tune.view(), { asked: tuneAsked, pin: pin.locked() ? pin.view('Engine map') : null }),
            xdrive: Object.assign(xdrive.view(), { wheel: wheelLine('on') }), wheel: wheelLine('flap'), warm: tab === WARMUP ? warmView() : null, tyres: tab === TYRES ? tyreView() : null, faults: faultsNow(), scroll,
            eth: ethPage && tab === 0 ? Object.assign(sensors.checkView(Number(settings.get('ethGauge')) || 0), { title: 'Ethanol check, version ' + (ctx.spec.version || '?') + ', platform ' + settings.get('tuner') }) : null };
        UI.draw(cv, G, ctx.theme(), v, act);
        await ui.image('MAIN_GFX', cv);
    };

    if (ui.onVisible) ui.onVisible((name, on) => { if (name !== 'MAIN') return; if (on) tune.opened(); else pin.lock(); });
    const go = (i) => { splashEnd = 0; tab = (i + UI.TABS.length) % UI.TABS.length; detail = null; if (ethPage) act.ethanol(); return render(); };
    [['BTN_ACK', 'ack'], ['BTN_OPEN', 'open'], ['BTN_CLOSE', 'close'], ['BTN_OEM', 'oem'], ['BTN_DRIVE', 'drive'], ['BTN_SCAN', 'scan'], ['BTN_CLEAR', 'clear']].forEach((b) => {
        if (ctx.hideButton) ctx.hideButton(b[0]);        // drawn on the page where the kit runs the screen
        ui.onClick(b[0], () => {
            if (/OPEN|CLOSE|OEM|DRIVE/.test(b[0]) && tab !== EXHAUST) return go(EXHAUST);       // seen first, then pressed
            if (/SCAN|CLEAR/.test(b[0]) && tab !== FAULTS) return go(FAULTS);
            return act[b[1]]();
        });
    });
    ui.onClick('BTN_PAGE', () => go(tab + 1));
    ctx.onTab((i) => go(i));
    ctx.onScroll((dy) => {
        if (tab !== FAULTS || detail) return false;
        const y = Math.max(0, Math.min(scroll.max, scroll.y + dy)), moved = y !== scroll.y;
        scroll.y = y;
        if (moved) repaint();
        return moved;
    });
    loop = ctx.loop('MAIN', 15, render);

    const lost = () => controller.armedSetting && !(controller.ident && controller.ident.present);
    settings.onChange((key, value) => {
        pin.settingChanged(key, value);
        if (key === 'demo') forget();
        if (key === 'tuner') sensors.platformChanged();
        if (key === 'ethGauge') sensors.setGauge(Number(value));
        repaint();
        Promise.resolve(REFRESH_KEYS.indexOf(key) >= 0 || lost() ? controller.refresh() : controller.ident.platform !== controller.platform && controller.repick())
            .then(() => key === 'tuner' && tune.refresh()).then(() => key === 'xdrive' && xdrive.refresh())
            .then(() => auto.settingsChanged(key)).then(repaint).catch((e) => log.error('settings', e));
    });

    setInterval(judge, TICK_MS);
    await diag.init();
    sensors.start();
    tyres.start();
    setInterval(() => { auto.tick().catch((e) => log.error('flap', e)); xdrive.watchIgnition(); }, 250);
    await controller.start();                 // reads only, and nothing at all while disarmed
    await tune.start(controller.link);        // nothing at all with Stock / other
    await xdrive.start(controller.link);      // nothing at all while its setting is off
    if (controller.link) controller.link.onAvailable((on) => controller.refresh().then(() => tune.refresh()).then(() => xdrive.refresh()).then(() => (on ? auto.linkUp() : null)).then(repaint).catch((e) => log.error('link', e)));
    setTimeout(() => hold.start(), 3000);     // (the units are identified first)
    setInterval(rescan({ car, dmeLost: lost, xdrive, controller, log, repaint }), RESCAN_MS);
    log.info('Wolf Monitor ready (platform ' + settings.get('tuner') + ', valve ' + controller.source + ')');
} });
