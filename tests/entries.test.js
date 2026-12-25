// The decoding tables themselves, read from memory: every entry for every code.
// A stream that decodes shows only the entries it happened to use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Inflater } from '../lib/index.js';
import { constants } from '../tools/wat.js';
import { check } from './check.js';
import { Opened } from './states.js';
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

const GIVEN = [
  complete(13, ...Array(256).fill(14), ...Array(12).fill(15)), // a second level with room for 256 codes of one length
  complete(1, ...Array(100).fill(10), ...Array(150).fill(11)), // with 12 bits, one bit leaves room for 11, but only literals of up to 10 go second
];

test('each entry of the tables says what the code says, and two symbols are in one entry exactly where its index settles both', () => {
  const opened = Opened.from(Opened.module()), { inflater, globals } = opened, u32 = new Uint32Array(inflater.memory.buffer);
  const seen = { plain: 0, [c.LROOT]: 0, [c.LWIDE]: 0, pairs: 0, whole: 0, extra: 0, near: 0 }; // so that nothing below is tested on nothing
  /** the entry that the decoder finds for these bits, by way of the first level if need be */
  const find = (at, root, mask, bits) => {
    const e = u32[at / 4 + (bits & mask)];
    return e >>> 24 !== c.ELSEWHERE >>> 24 ? e : u32[at / 4 + ((e >>> 8) & 0x1fff) + ((bits >>> root) & ((1 << (e >>> 21 & 7)) - 1))];
  };
  const kind = (n) => (n & 0xff000000) >>> 0;
  for (let i = 0; i < 90; i++) {
    // Any code; or a few short codes and many of one length, for any symbols; or short codes for lengths and near distances.
    const short = r(4), many = 2 ** r(8), lit = Array(286).fill(0), dist = Array(30).fill(0), matches = i % 3 === 2;
    const code = GIVEN[i] ?? (i % 3 ? tree(r, r.pick([2, 4, 10, 30, 150, 286]), 15) : [...Array.from({ length: short }, (_, l) => l + 1), ...Array(many).fill(Math.max(1, short + Math.log2(many)))]).sort((a, b) => matches ? a - b : 0);
    const first = matches ? r.sample(LENGTHS.map((_, n) => 257 + n), 8) : [];
    const symbols = [...new Set([...first, ...(code.length === 1 ? [256] : GIVEN[i] ? [256, 257, 258, 259] : r.pick([[256], [256, 257, 285], [255, 256], [0, 256]])), ...r.sample([...Array(256).keys()], 256), ...r.sample([...lit.keys()], 286)])];
    if (code.length < 10 && matches) symbols.unshift(256, 1);
    const spread = matches ? [...new Set([...r.sample([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 5), ...r.sample([...dist.keys()], 1 + r(20))])] : r.sample([...dist.keys()], 1 + r(30));
    code.forEach((l, j) => { lit[symbols[j]] = l; });
    if (!lit[256]) continue;
    tree(r, spread.length, 15).forEach((l, j) => { dist[spread[j]] = l; });
    const bits = new Bits(), [literal] = dynamicHeader(bits, 1, lit, dist), literals = [...Array(256).keys()].filter((s) => lit[s]), long = (i in GIVEN || r(5) > 0) && literals.length > 0;
    for (let k = 0; long && k < c.LONGTRIAL + 1000; k++) bits.code(literal[r.pick(literals)]);
    opened.renew();
    opened.memory.fill(0, c.LTAB, c.LTAB + 4 * c.LFIRST);
    inflater.push(bits.code(literal[256]).put(0, i in GIVEN ? 8 * c.PLENTY : r.pick([80, 80, 8 * c.PLENTY])).done());
    inflater.start('raw');
    while (inflater.step() !== 'done');

    const { value: mask } = globals.lmask, root = Math.log2(mask + 1), longest = Math.max(1, ...lit);
    assert(long ? root === c.LROOT || root === c.LWIDE : root === Math.min(c.LROOT, longest), `code ${i}: ${root} bits`);
    seen[long ? root : 'plain']++;
    const meant = decoded(lit), distances = decoded(dist);
    /** What an entry says of one symbol: its bits, of which `n` are the code, and byte 3. */
    const alone = (s) => s < 0 ? c.INVALID + 0x301 : s < 256 ? c.LITERAL + c.ONE + s * 256 + lit[s] : s === 256 ? c.END + (lit[s] + 2) * 256 + lit[s] : c.LENGTH + (s - 257) * 2 ** 19 + (lit[s] + 2) * 256 + lit[s] + LENGTHS[s - 257][1];
    for (let b = 0; b < 1 << 15; b++) {
      const got = find(c.LTAB, c.LROOT, mask, b), s = meant[b], n = lit[s];
      let expected = alone(s);
      if (long && n <= root - 2) {
        const known = b & mask; // the rest of `b` must not matter
        if (s < 256) {
          const next = meant[known >> n];
          if (next >= 0 && next < 256 && lit[next] <= Math.min(10, root - n)) { expected = c.LITERAL + 2 * c.ONE + next * 2 ** 16 + s * 256 + n + lit[next]; seen.pairs++; }
        } else if (s > 256 && s !== 284) {
          const [base, extra] = LENGTHS[s - 257], length = base + ((known >> n) & (2 ** extra - 1)), taken = n + extra, d = distances[known >> taken];
          if (taken <= root - 2 && d >= 0 && dist[d] <= Math.min(c.DROOT, root - taken)) {
            // copied 16 bytes at a time, a match must not need what it has made itself
            if (DISTANCES[d][0] >= Math.min(length, 16)) { expected = Math.min(length, 227) * c.ONE + d * 2 ** 19 + (taken + dist[d] + 2) * 256 + taken + dist[d] + DISTANCES[d][1]; seen.whole++; seen.extra += extra; } else seen.near++;
          }
        }
      }
      if (b <= mask && n > c.LROOT) { // a second level is as large as the longest code in it needs
        const longest = Math.max(...Array.from({ length: 16 }, (_, more) => lit[meant[(b & (1 << c.LROOT) - 1) + (more << c.LROOT)]])), e = u32[c.LTAB / 4 + b];
        assert.deepEqual([kind(e), e >>> 21 & 7], [c.ELSEWHERE, longest - c.LROOT], `code ${i}, second level of ${b.toString(2)}`);
        assert(((e >>> 8) & 0x1fff) >= c.LFIRST);
      }
      if (got !== expected) assert.fail(`code ${i}, literal/length bits ${b.toString(2)}, symbol ${s}: 0x${got.toString(16)}, not 0x${expected.toString(16)}`);
    }
    for (let b = 0; b < 1 << 15; b++) {
      const got = find(c.DTAB, c.DROOT, 255, b), s = distances[b], expected = s < 0 ? c.INVALID + 0x301 : s * 2 ** 19 + (dist[s] + 2) * 256 + dist[s] + DISTANCES[s][1];
      if (got !== expected) assert.fail(`code ${i}, distance bits ${b.toString(2)}, symbol ${s}: 0x${got.toString(16)}, not 0x${expected.toString(16)}`);
    }
  }
  assert(Object.values(seen).every((n) => n > 5), JSON.stringify(seen));
  // what the symbols stand for
  LENGTHS.forEach(([base, extra], i) => assert.deepEqual([...u32.subarray(c.LBASE / 4 + 2 * i, c.LBASE / 4 + 2 * i + 2)], [base, 2 ** extra - 1]));
  DISTANCES.forEach(([base, extra], i) => assert.deepEqual([...u32.subarray(c.DBASE / 4 + 2 * i, c.DBASE / 4 + 2 * i + 2)], [base + c.PLACE, 2 ** extra - 1]));
  for (let n = 0; n <= 16; n++) assert.equal(inflater.memory[c.NEAR + n], DISTANCES.findIndex(([base]) => base >= n));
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
