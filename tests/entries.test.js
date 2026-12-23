// The decoding tables themselves, read from memory: every entry for every code.
// A stream that decodes shows only the entries it happened to use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Inflater } from '../lib/index.js';
import { constants } from '../tools/wat.js';
import { check } from './check.js';
import { Bits, DISTANCES, LENGTHS, canonical, dynamicHeader, random, tree } from './streams.js';

const r = random(9), c = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'));

/** For every 15 bits that can come next, the symbol they start with, or -1. */
function decoded(lengths) {
  const symbols = new Int16Array(1 << 15).fill(-1);
  canonical(lengths).forEach(([value, n], symbol) => {
    let bits = 0;
    for (let i = 0; i < n; i++) bits |= ((value >> i) & 1) << (n - 1 - i);
    for (; bits < 1 << 15; bits += 1 << n) symbols[bits] = symbol;
  });
  return symbols;
}

/** The lengths of a complete code of up to 15 bits with these, and as few others as possible: one for each bit of what is left. */
const complete = (...some) => { const rest = some.reduce((left, l) => left - 2 ** (15 - l), 2 ** 15); return [...Array.from({ length: 15 }, (_, bit) => (rest >> bit) & 1 ? [15 - bit] : []).flat(), ...some]; };

// First a second level with room for 256 codes of one length. Then literals that take up 5/16 and 9/32 of the
// table, so that a pair of them takes up 9.8 % and 7.9 %, on both sides of PAIRSHARE. The rest is not literals.
const GIVEN = [complete(13, ...Array(256).fill(14), ...Array(12).fill(15)), [1, 3, 5, 5, ...Array(5).fill(4)], [1, 3, 4, 5, ...Array(9).fill(5)]];

test('each entry of the tables says what the code says, and entries are paired exactly when enough of them would be', () => {
  const inflater = new Inflater(), u32 = new Uint32Array(inflater.memory.buffer), seen = { paired: 0, single: 0 };
  const extra = (value, bits) => [value, bits, 2 ** bits - 1]; // base, how many extra bits, and their mask
  /** where the decoder finds the entry for these bits, by way of the first level if need be */
  const find = (at, words, root, mask, bits) => {
    const e = u32[at / 4 + (bits & mask) * words];
    return at / 4 + words * ((e & (c.SPECIAL | c.END | c.INVALID)) !== c.SPECIAL ? bits & mask : ((e >>> 16) & 0xfff) + ((bits >>> root) & ((1 << (e >>> 28)) - 1)));
  };
  for (let i = 0; i < 50; i++) {
    // any code, or a few short codes and many of one length; if the short ones are not for literals there are few pairs,
    // and if one is for the first or the last literal it counts like any other
    const short = r(4), many = 2 ** r(8), lit = Array(286).fill(0), dist = Array(30).fill(0);
    const code = GIVEN[i] ?? (i % 2 ? tree(r, r.pick([1, 2, 4, 10, 30, 150, 286]), 15) : [...Array.from({ length: short }, (_, l) => l + 1), ...Array(many).fill(Math.max(1, short + Math.log2(many)))]);
    const symbols = [...new Set([...(code.length === 1 ? [256] : GIVEN[i] ? [256, 257, 258, 259] : r.pick([[256], [256, 257, 285], [255, 256], [0, 256]])), ...r.sample([...Array(256).keys()], 256), ...r.sample([...lit.keys()], 286)])], spread = r.sample([...dist.keys()], 1 + r(30));
    code.forEach((l, j) => { lit[symbols[j]] = l; });
    tree(r, spread.length, 15).forEach((l, j) => { dist[spread[j]] = l; });
    const bits = new Bits(), [literal] = dynamicHeader(bits, 1, lit, dist), literals = [...Array(256).keys()].filter((s) => lit[s]), long = (i in GIVEN || r(4) > 0) && literals.length > 0;
    for (let k = 0; long && k < 2 * c.TRIAL; k++) bits.code(literal[r.pick(literals)]);
    const table = u32.subarray(c.LTAB / 4, c.LTAB / 4 + (1 << c.LROOT)).fill(0);
    inflater.reset();
    inflater.push(bits.code(literal[256]).put(0, 80).done());
    inflater.start('raw');
    while (inflater.step() !== 'done');

    const meant = decoded(lit), second = (b) => { const s = meant[b], after = meant[b >> lit[s]]; return s >= 0 && s < 256 && after >= 0 && after < 256 && lit[s] + lit[after] <= c.LROOT ? after : -1; };
    let pairs = 0;
    for (let b = 0; b < 1 << c.LROOT; b++) pairs += second(b) >= 0;
    const paired = long && pairs * 2 ** (22 - c.LROOT) >= c.PAIRSHARE, longest = Math.min(c.LROOT, Math.max(1, ...lit));
    if (long) seen[paired ? 'paired' : 'single']++;
    assert.equal(table.filter((e) => (e & (c.LITERAL | c.INVALID)) === (c.LITERAL | c.INVALID)).length, paired ? pairs : 0, `code ${i}, entries with two literals`);
    for (let b = 0; b < 1 << 15; b++) {
      const got = u32[find(c.LTAB, 1, c.LROOT, (1 << (paired ? c.LROOT : longest)) - 1, b)], s = meant[b], also = paired && lit[s] <= c.LROOT ? second(b & ((1 << c.LROOT) - 1)) : -1;
      const taken = (lit[s] + 2) << 8, [base, more, mask] = s > 256 ? extra(...LENGTHS[s - 257]) : [s, 0, 0];
      const expected = s < 0 ? c.SPECIAL + c.INVALID + 0x301 : s === 256 ? taken + lit[s] + c.SPECIAL + c.END : s > 256 ? taken + lit[s] + more + base * 2 ** 16 + mask * 2 ** 25
        : also >= 0 ? taken + lit[s] + lit[also] + c.LITERAL + 0x80 + s * 2 ** 16 + also * 2 ** 24 : taken + lit[s] + c.LITERAL + 0x40 + s * 2 ** 16;
      if (b < 1 << c.LROOT && lit[s] > c.LROOT) { // a second level is as large as the longest code in it needs
        const longest = Math.max(...Array.from({ length: 16 }, (_, more) => lit[meant[b + (more << c.LROOT)]]));
        assert.equal(u32[c.LTAB / 4 + b] >>> 28, longest - c.LROOT, `code ${i}, second level of ${b.toString(2)}`);
      }
      if (got !== expected) assert.fail(`code ${i}, literal/length bits ${b.toString(2)}, symbol ${s}: 0x${got.toString(16)}, not 0x${expected.toString(16)}`);
    }
    const distances = decoded(dist);
    for (let b = 0; b < 1 << 15; b++) {
      const at = find(c.DTAB, 2, c.DROOT, 255, b), s = distances[b], [base, more, mask] = s < 0 ? [0, 0, 0] : extra(...DISTANCES[s]);
      const expected = s < 0 ? c.SPECIAL + c.INVALID + 0x301 : ((dist[s] + 2) << 8) + dist[s] + more + base * 2 ** 16;
      if (u32[at] !== expected || (s >= 0 && u32[at + 1] !== mask)) assert.fail(`code ${i}, distance bits ${b.toString(2)}, symbol ${s}: 0x${u32[at].toString(16)}, not 0x${expected.toString(16)}`);
    }
  }
  assert(seen.paired > 5 && seen.single > 5, JSON.stringify(seen));
});

test('more than 255 codes of one length, and nothing of it is left for the next block', () => {
  const inflater = new Inflater();
  for (let long = 8; long <= 15; long++) for (const many of [256, 270, 280]) {
    const lengths = complete(...Array(many).fill(long)), few = Array(257).fill(0);
    if (many > 2 ** long || lengths.length > 286) continue;
    few[7] = few[256] = 1;
    const all = Array(286).fill(0);
    lengths.forEach((l, i) => { all[(i + 200) % 286] = l; });
    if (!all[256]) all[256] = all.splice(all.indexOf(long), 1, 0)[0];
    const bits = new Bits();
    for (const [last, code] of [[0, all], [0, few], [0, all], [1, few]]) {
      const [literal] = dynamicHeader(bits, last, code, [1]), symbols = [...Array(256).keys()].filter((s) => literal[s]);
      for (let i = 0; i < 300; i++) bits.code(literal[r.pick(symbols)]);
      bits.code(literal[256]);
    }
    assert.equal(check(r, inflater, { data: bits.done(), format: 'raw' }).kind, 'done');
  }
});
