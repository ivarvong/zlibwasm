// How much work the decoder does, counted and not timed: the rounds of every loop
// in the module. A fast path that is never taken gives the right output too, and
// nothing else in the suite would say so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Inflater } from '../lib/index.js';
import { assemble, constants, expand, parse } from '../tools/wat.js';
import { Bits, dynamicHeader, random } from './streams.js';

/** The module with a counter at each loop and each memory.copy, and what they say since the last time, as { 'function $label': rounds }. */
const { wasm, rounds } = (() => {
  const tree = parse(expand(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'))), names = [];
  const counter = (name) => { const global = `$n${names.push(name)}`; return parse(`(global.set ${global} (i32.add (global.get ${global}) (i32.const 1)))`); };
  const visit = (node, fn) => {
    for (let i = 0; i < node.length; i++) {
      if (!Array.isArray(node[i])) continue;
      visit(node[i], fn);
      if (node[i][0] === 'loop') node[i].splice(2, 0, ...counter(`${fn} ${node[i][1]}`));
      if (node[i][0] === 'memory.copy') node.splice(i++, 0, ...counter(`${fn} copy`));
    }
  };
  for (const field of tree[0]) if (field[0] === 'func') visit(field, typeof field[1] === 'string' ? field[1].slice(1) : String(field[1][1]));
  tree[0].push(...parse(names.map((_, i) => `(global $n${i + 1} (export "${i}") (mut i32) (i32.const 0))`).join(' ')));
  tree[0].push(...parse('(export "long" (global $long))'));
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(assemble(tree)));
  return { wasm: exports, rounds: () => { const sums = {}; names.forEach((name, i) => { sums[name] = (sums[name] ?? 0) + exports[i].value; exports[i].value = 0; }); return sums; } };
})();
const inflater = new Inflater(wasm), r = random(12), c = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'));

/** Inflate all of `data` in whole steps. Returns the size of the output, the number of steps, and a function that says how many rounds the loops of these functions took; $fast stands for all three. */
function work(data, format, options) {
  inflater.reset();
  inflater.start(format, options);
  rounds();
  let state, steps = 0;
  for (let at = 0; state !== 'done'; steps++) { at += inflater.push(data.subarray(at)); state = inflater.step(); }
  const counts = rounds();
  return { size: inflater.produced, steps, of: (...names) => Object.entries(counts).reduce((sum, [name, n]) => sum + (!names.length || names.some((some) => [name, name.replace(/^fast[wl]/, 'fast')].some((name) => `${name} `.startsWith(`${some} `))) ? n : 0), 0) };
}
const { Z_HUFFMAN_ONLY: strategy } = zlib.constants;
const atMost = (n, most) => assert(n <= most, `${n} rounds, expected at most ${most}`);

test('literals: four entries a round, of two literals each if the codes are short', () => {
  const plain = (n, kinds) => Buffer.from(Array.from({ length: n }, () => Math.min(r(kinds), r(kinds))));
  const short = work(zlib.deflateSync(plain(1e6, 12), { strategy }), 'zlib'), long = work(zlib.deflateSync(plain(1e6, 190), { strategy }), 'zlib');
  atMost(short.of('fast'), 1e6 / 7);
  atMost(long.of('fast'), 1e6 / 3.9);
  for (const w of [short, long]) { atMost(w.of('step'), 1e6 / 100); atMost(w.of('build', 'lengths', 'put'), 1e6 / 8); atMost(w.of('join'), 1e6 / 12); atMost(w.steps, 19); }
});

test('the four entries that a round takes are the same code, and the three functions differ in nothing but what they are for', () => {
  const text = fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8');
  const body = (name) => { const at = text.indexOf(`(func $${name} `); return text.slice(text.indexOf('\n', at), text.indexOf('\n\n', at)); };
  const [fast, fastw, fastl] = ['fast', 'fastw', 'fastl'].map(body);
  for (const code of [fast, fastw, fastl]) {
    const copies = code.match(/ \(br_if \$rare [^;]*?(;; I4\n[^;]*?)?\(local\.set \$e \(local\.get \$next\)\)\n/g);
    assert.equal(copies?.length, 4);
    assert.equal(new Set(copies).size, 1);
  }
  // $fastw: the mask is a constant, no distance is looked at, and every code is one (tests/tables.test.js)
  const constant = fast.replaceAll('(local.get $mask)', '(i32.const 4*LFIRST-4)').replace('(local $mask i32) ', '').replace(/.*\(local\.set \$mask .*\n/, '');
  const all = `(local.set $rc (select (i32.const 1) (i32.const E_LCODE) (i32.lt_u (local.get $e) (i32.const INVALID))))`, ends = `(local.set $rc (i32.const 1))   ;; it has no INVALID entries: $join has made it, for a code without a gap`;
  assert.equal(fastw, constant.replace(all, () => ends).replace(/.*\(br_if \$far .*\n/g, '').replace(/.*\(block \$far\n/, '').replace(/\n.*E_FAR\)\)\)/, ''));
  // $fastl: its straight path goes up to 64 bytes, and copies as many
  const copy = (at) => `        (v128.store offset=${at} align=1 (local.get $wp) (v128.load offset=PLACE+${at} align=1 (local.get $src)))\n`;
  const straight = fastw.indexOf('(br $round))');
  assert.equal(fastl, fastw.slice(0, straight).replaceAll('32*ONE+0xffffff', '64*ONE+0xffffff').replaceAll(copy(16), copy(16) + copy(32) + copy(48)) + fastw.slice(straight));
});

test('matches of up to 32 bytes: most take one entry, four a round, and longer ones a round each', () => {
  // words of 4 to 9 bytes, the same ones again and again, so nearly all there is are matches of about that length
  const words = Array.from({ length: 200 }, () => r.bytes(4 + r(6))), text = Buffer.concat(Array.from({ length: 150000 }, () => words[Math.min(r(200), r(200))])), size = text.length;
  const data = zlib.deflateRawSync(text), w = work(data, 'raw'), symbols = 150000;
  assert.equal(w.size, size);
  atMost(w.of('fast $round'), symbols / 2.8); // 4 a round, but one that needs a second lookup ends its round
  atMost(w.of('fast $chunk'), symbols / 7);
  atMost(w.of('join'), size / 40);
  const phrases = Array.from({ length: 40 }, () => r.bytes(40 + r(100))), long = work(zlib.deflateRawSync(Buffer.concat(Array.from({ length: 20000 }, () => r.pick(phrases)))), 'raw');
  atMost(long.of('fast $round'), 20000 * 1.4);
  atMost(long.of('fast $chunk'), 20000 * 3.6);
  // Where many are of 35 to 66 bytes, they go four a round as well, in $fastl. Elsewhere it is $fastw as soon as there are 32 KiB.
  const lines = Array.from({ length: 30 }, () => r.bytes(36 + r(28))), middle = work(zlib.deflateRawSync(Buffer.concat(Array.from({ length: 40000 }, () => r.pick(lines)))), 'raw');
  atMost(middle.of('fast $round'), 40000 / 2);
  assert(middle.of('fastl $round') > 0.8 * middle.of('fast $round') && w.of('fastw $round') > 0.8 * w.of('fast $round') && w.of('fastl') === 0);
});

test('the loop for longer matches is for blocks where more than one symbol in 64 is a length of 35 to 66 bytes, by their codes', () => {
  /** a block whose code gives these symbols these lengths, and 256 and some literals the rest */
  const chosen = (given) => {
    const lit = Object.assign(Array(286).fill(0), given), rest = [...Array(20).keys()];
    let left = 4096 - Object.values(given).reduce((sum, n) => sum + (4096 >> n), 0);
    for (let n = 1; left; n++) if (left >= 4096 >> n) { lit[rest.pop()] = n; left -= 4096 >> n; }
    // the longest code ends the block: split it in two, for 256 and the literal it was
    const last = lit.findLastIndex((n, s) => s < 256 && n === Math.max(...lit.slice(0, 256)));
    lit[256] = ++lit[last];
    const bits = new Bits(), [literal] = dynamicHeader(bits, 1, lit, [1]), literals = lit.flatMap((n, s) => (n && s < 256 ? [s] : []));
    for (let i = 0; i < 300; i++) bits.code(literal[r.pick(literals)]);
    work(bits.code(literal[256]).put(0, 8 * 2100).done(), 'raw');
    return long.value;
  };
  const { long } = wasm;
  assert.deepEqual([{ 273: 6 }, { 274: 5 }, { 275: 6, 276: 10 }, { 276: 7 }, { 272: 3, 277: 3 }, { 273: 7, 274: 8, 275: 8, 276: 10 }].map(chosen), [0, 1, 1, 0, 0, 1]);
});

test('matches: 64 bytes a round, or 9 to 16 if the distance is shorter than 16', () => {
  for (const [distance, most] of [[40, 52], [16, 52], [1, 16], [3, 15], [5, 15], [9, 9]]) {
    const w = work(zlib.deflateRawSync(Buffer.alloc(1e6, r.bytes(distance)), { level: 9 }), 'raw');
    atMost(w.of('fast $chunk'), 1.15 * 1e6 / most); // 258 is not a multiple of these, and takes five of 64
    atMost(w.of('fast $round'), 1.05 * 1e6 / 258);
    atMost(w.of('step'), 1e6 / 40);
    atMost(w.steps, 19);
  }
});

test('a step ends where memory does, instead of going on byte by byte', () => {
  const data = zlib.deflateRawSync(Buffer.alloc(3e6)), { WHIST, OUTCAP, FASTOUT } = c;
  inflater.reset();
  inflater.start('raw');
  inflater.push(data);
  inflater.step(); // this one ends in the middle of a match, at its budget
  rounds();
  let slow = 0;
  for (let i = 0; i < 40; i++) {
    assert.equal(inflater.step(), 'more');
    assert(inflater.output.length > OUTCAP - FASTOUT - (i ? 0 : WHIST), `${inflater.output.length} bytes`);
    slow += rounds()['step $next'];
  }
  atMost(slow, 257);
});

test('checksums: 32 bytes a round for CRC-32 and 64 for Adler-32, and none that nobody asked for', () => {
  const plain = r.bytes(1e6);
  for (const [format, data] of [['gzip', zlib.gzipSync(plain, { level: 0 })], ['zlib', zlib.deflateSync(plain, { level: 0 })]]) {
    const w = work(data, format), c = work(data, format, { inputCrc: true });
    atMost(w.of('crc32', 'crctab'), format === 'gzip' ? 1.5 * 1e6 / 32 : 0);
    atMost(w.of('adler32'), format === 'zlib' ? 1.2 * 1e6 / 64 : 0);
    atMost(c.of('crc32', 'crctab') - w.of('crc32', 'crctab'), 1.5 * 1e6 / 32);
    for (const { of, steps } of [w, c]) { atMost(of('crctab'), 2000); atMost(of('step'), 500); atMost(steps, 19); } // stored blocks go in one copy each
  }
  atMost(work(zlib.deflateRawSync(plain), 'raw').of('crc32', 'crctab', 'adler32'), 0);
});

test('small blocks cost little: small tables, zeros skipped, and the fixed code set up once', () => {
  const lit = Array(286).fill(0), bits = new Bits();
  lit[65] = 1; lit[66] = lit[256] = 2;
  const [literal] = dynamicHeader(bits, 1, lit, [1]);
  for (let i = 0; i < 20; i++) bits.code(literal[65 + r(2)]);
  const one = work(bits.code(literal[256]).put(0, 400).done(), 'raw');
  atMost(one.of('build', 'join'), 400); // most of the 316 lengths are zeros, which go eight at a time, both times
  atMost(one.of('step'), 35); // $lengths fills up by itself
  atMost(one.of(), 1250);
  // $join waits for 2 KiB of output unless there is enough input behind the first 128 bytes, and room for the output
  const joins = (behind, options) => { const bits = new Bits(), [literal] = dynamicHeader(bits, 1, lit, [1]); for (let i = 0; i < 1000; i++) bits.code(literal[65 + r(2)]); return work(bits.code(literal[256]).put(0, 8 * behind).done(), 'raw', options).of('join'); };
  assert.deepEqual([joins(8) > 0, joins(600) > 0, joins(600, { maxOutput: 2100 }) > 0, joins(600, { maxOutput: 2000 }) > 0], [false, true, true, false]);
  assert(joins(3000) > 1.5 * joins(600)); // and with 2 KiB of input the table is twice as large
  const fixed = new Bits();
  for (let i = 0; i < 1000; i++) fixed.put(i === 999 ? 1 : 0, 1).put(1, 2).code([0x30 + 65, 8]).code([0, 7]);
  const many = work(fixed.done(), 'raw');
  atMost(many.of('step copy'), 2);
  atMost(many.of(), 5000);
  atMost(many.steps, 19);
});
