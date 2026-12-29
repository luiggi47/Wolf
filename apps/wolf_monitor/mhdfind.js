'use strict';
/**
 * mhdfind.js - looks for the ethanol content where MHD keeps its own values, by reading only. MHD publishes no place for
 * it. Its map and flap settings are known to sit at 0xB00060FD and 0xB00060E5 (mhd.js) with DME software 5C64 and 5D55:
 * the 1 KB around them is searched as bootmod3's block is (bm3find.js) for what the flex gauge shows. EXPERIMENTAL:
 * that the ethanol content is in there is a guess until a car shows it. Other DME software: nothing is read.
 */
const { Bm3Finder } = require('./bm3find');

const BASE = 0xB0006000, SOFTWARE = ['00005C64', '00005D55'];
const LIST_AT = 20, ENTRY = 8, PROGRAM = 0x08;          // 22 F1 01: 8-byte entries (class, id, version) from byte 20

/** 22 F1 01's reply -> the program's id as 8 hex digits, a known one first; null: none in it */
function program(reply) {
    const ids = [], hex = (b) => Buffer.from(b).toString('hex').toUpperCase();
    if (!reply || reply[0] !== 0x62 || reply[1] !== 0xF1 || reply[2] !== 0x01) return null;
    for (let i = LIST_AT; i + ENTRY <= reply.length; i += ENTRY) if (reply[i] === PROGRAM) ids.push(hex(reply.slice(i + 1, i + 5)));
    const all = hex(reply), known = SOFTWARE.filter((s) => all.indexOf('08' + s) >= 0)[0];       // (as mhd.js finds it)
    return known || ids[0] || null;
}
const baseOfProgram = (id) => (SOFTWARE.indexOf(id) >= 0 ? BASE : null);

class MhdFinder extends Bm3Finder {
    async identify() {
        const id = program(await this.read({ sid: 0x22, data: [0xF1, 0x01] }));
        if (!id) throw new Error('the DME didn\'t say its software');
        this.s.rom = id; this.s.base = baseOfProgram(id);
        if (this.s.base === null) throw new Error('DME software ' + id + ': where MHD keeps its values isn\'t known');
    }
}

module.exports = { MhdFinder, program, baseOfProgram, BASE };
