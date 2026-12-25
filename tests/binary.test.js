// What the assembler makes is what the text says: read back by a decoder that
// shares nothing with it, and run and compared with the specification's
// arithmetic, done here with BigInt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WatError, assemble, parse } from '../tools/wat.js';
import { disassemble, read } from './disassemble.js';
import { random } from './streams.js';

const root = new URL('../', import.meta.url), file = (path) => fs.readFileSync(new URL(path, root));

test('lib/inflate.wasm says, instruction by instruction, what build.js --wat prints', () => {
  const wat = execFileSync(process.execPath, [fileURLToPath(new URL('build.js', root)), '--wat'], { encoding: 'utf8' }), lines = disassemble(file('lib/inflate.wasm'));
  assert.deepEqual(lines, read(wat));
  assert(lines.length > 3000);
});

// ---- expressions with a known value --------------------------------------------------

const data = random(4).bytes(256), hex = (bytes) => [...bytes].map((b) => `\\${b.toString(16).padStart(2, '0')}`).join('');
const FREE = 40000; // memory for stores; `data` is at 0

/** One integer type's instructions (4.3.2), on unsigned BigInts of `bits` bits. */
function arithmetic(bits) {
  const n = BigInt(bits), s = (x) => BigInt.asIntN(bits, x), digits = (x) => x.toString(2).padStart(bits, '0'), zeros = (d) => BigInt(d.indexOf('1') < 0 ? bits : d.indexOf('1'));
  return {
    unary: { clz: (a) => zeros(digits(a)), ctz: (a) => zeros([...digits(a)].reverse().join('')), popcnt: (a) => BigInt(digits(a).replaceAll('0', '').length) },
    binary: {
      add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b, and: (a, b) => a & b, or: (a, b) => a | b, xor: (a, b) => a ^ b,
      div_s: (a, b) => s(a) / s(b), div_u: (a, b) => a / b, rem_s: (a, b) => s(a) % s(b), rem_u: (a, b) => a % b,
      shl: (a, b) => a << b % n, shr_s: (a, b) => s(a) >> b % n, shr_u: (a, b) => a >> b % n, rotl: (a, b) => a << b % n | a >> n - b % n, rotr: (a, b) => a >> b % n | a << n - b % n,
    },
    compare: {
      eq: (a, b) => a === b, ne: (a, b) => a !== b, lt_s: (a, b) => s(a) < s(b), lt_u: (a, b) => a < b, gt_s: (a, b) => s(a) > s(b), gt_u: (a, b) => a > b,
      le_s: (a, b) => s(a) <= s(b), le_u: (a, b) => a <= b, ge_s: (a, b) => s(a) >= s(b), ge_u: (a, b) => a >= b,
    },
  };
}
const INT = { i32: arithmetic(32), i64: arithmetic(64) }, unsigned = { i32: (x) => BigInt.asUintN(32, x), i64: (x) => BigInt.asUintN(64, x) };
const FLOAT = { eq: (a, b) => a === b, ne: (a, b) => a !== b, lt: (a, b) => a < b, gt: (a, b) => a > b, le: (a, b) => a <= b, ge: (a, b) => a >= b };
/** a vector's lanes of `size` bytes as numbers, and back */
const lanes = (v, size, signed) => Array.from({ length: 16 / size }, (_, i) => signed ? v.readIntLE(i * size, size) : v.readUIntLE(i * size, size));
const vector = (size, values) => { const v = Buffer.alloc(16); values.forEach((x, i) => v.writeUIntLE(Number(BigInt.asUintN(size * 8, BigInt(x))), i * size, size)); return v; };
const by = (size, f) => (a, b) => { const x = lanes(a, size), y = b && lanes(b, size); return vector(size, x.map((v, i) => f(v, y?.[i]))); };
const pairs = (size, signed) => (a) => { const x = lanes(a, size, signed); return vector(2 * size, x.filter((_, i) => i % 2).map((v, i) => v + x[2 * i])); };
const V1 = {
  'i16x8.extadd_pairwise_i8x16_s': pairs(1, true), 'i16x8.extadd_pairwise_i8x16_u': pairs(1), 'i32x4.extadd_pairwise_i16x8_u': pairs(2),
  'i16x8.extend_low_i8x16_u': (a) => vector(2, [...a.subarray(0, 8)]), 'i16x8.extend_high_i8x16_u': (a) => vector(2, [...a.subarray(8)]),
};
const V2 = {
  'v128.and': by(1, (a, b) => a & b), 'v128.or': by(1, (a, b) => a | b), 'v128.xor': by(1, (a, b) => a ^ b), 'i16x8.add': by(2, (a, b) => a + b), 'i32x4.add': by(4, (a, b) => a + b), 'i16x8.mul': by(2, (a, b) => a * b),
  'i32x4.lt_u': by(4, (a, b) => a < b ? -1 : 0), 'i32x4.le_u': by(4, (a, b) => a <= b ? -1 : 0), 'i32x4.ge_u': by(4, (a, b) => a >= b ? -1 : 0),
  'i8x16.swizzle': (a, b) => vector(1, [...b].map((i) => a[i] ?? 0)),
  'i32x4.dot_i16x8_s': (a, b) => { const x = lanes(a, 2, true), y = lanes(b, 2, true); return vector(4, [0, 2, 4, 6].map((i) => x[i] * y[i] + x[i + 1] * y[i + 1])); },
};

/** Makes random expressions: [text, value]. Integers are unsigned BigInts, vectors Buffers. `locals` collects declarations. */
function expressions(r, locals) {
  const literal = { i32: () => integer('i32', 32), i64: () => integer('i64', 64), f64() { const v = r.pick([0, 1.5, -2.25, 1e300, 4294967296, 2 ** 53 + 2, 1.8446744073709552e19, 0.1, -1e-7, 42]); return [`(f64.const ${v})`, v]; }, v128() {
    const size = r.pick([1, 2, 4, 8]), v = r.bytes(16), all = Array.from({ length: 16 / size }, (_, i) => written(size * 8, BigInt(`0x${Buffer.from(v.subarray(i * size, i * size + size)).reverse().toString('hex')}`)));
    return [`(v128.const i${size * 8}x${16 / size} ${all.join(' ')})`, v];
  } };
  /** one of the ways to write a number */
  function written(bits, v) { return r.pick([() => `${v}`, () => `${BigInt.asIntN(bits, v)}`, () => `0x${v.toString(16)}`, () => `+${v}`, () => `${v}`.replace(/\B(?=(\d{3})+$)/g, '_')])(); }
  function integer(type, bits) { const v = unsigned[type](r.pick([0n, 1n, -1n, 1n << BigInt(bits - 1), (1n << BigInt(bits - 1)) - 1n, BigInt(r(200)), BigInt(r(2 ** 31)) * BigInt(r(2 ** 31)) + 1n, 1n << BigInt(r(bits))])); return [`(${type}.const ${written(bits, v)})`, v]; }
  /** an address, and the immediates that take it to `at` */
  const place = (at, size, how) => { const offset = r(at + 1); return `${how} ${offset || r(2) ? `offset=${offset} ` : ''}${r(2) ? `align=${2 ** r(Math.log2(size) + 1)} ` : ''}(i32.const ${at - offset})`; };
  const load = { i32: ['i32.load 4', 'i32.load8_s 1', 'i32.load8_u 1', 'i32.load16_s 2', 'i32.load16_u 2'], i64: ['i64.load 8', 'i64.load8_u 1', 'i64.load16_u 2', 'i64.load32_u 4'] };
  const store = { i32: ['i32.store i32.load 4', 'i32.store8 i32.load8_u 1', 'i32.store16 i32.load16_u 2'], i64: ['i64.store i64.load 8'] };
  const from = (size, at) => BigInt(`0x${Buffer.from(data.subarray(at, at + size)).reverse().toString('hex')}`);

  const special = {
    i32: [
      (d) => { const [t, v] = make('i32', d); return [`(i32.eqz ${t})`, BigInt(v === 0n)]; }, (d) => { const [t, v] = make('i64', d); return [`(i64.eqz ${t})`, BigInt(v === 0n)]; },
      (d) => { const [t, v] = make('i64', d); return [`(i32.wrap_i64 ${t})`, unsigned.i32(v)]; },
      (d) => { const type = r.pick(['i32', 'i64']), [name, f] = r.pick(Object.entries(INT[type].compare)), [a, x] = make(type, d), [b, y] = r(4) ? make(type, d) : [a, x]; return [`(${type}.${name} ${a} ${b})`, BigInt(f(x, y))]; },
      (d) => { const [name, f] = r.pick(Object.entries(FLOAT)), [a, x] = make('f64', d), [b, y] = r(3) ? make('f64', d) : [a, x]; return [`(f64.${name} ${a} ${b})`, BigInt(f(x, y))]; },
      (d) => { const [t, v] = make('v128', d), lane = r(4); return [`(i32x4.extract_lane ${lane} ${t})`, BigInt(v.readUInt32LE(4 * lane))]; },
    ],
    i64: [
      (d) => { const [t, v] = make('i32', d); return [`(i64.extend_i32_u ${t})`, v]; }, (d) => { const [t, v] = make('i32', d); return [`(i64.extend_i32_s ${t})`, unsigned.i64(BigInt.asIntN(32, v))]; },
      (d) => { const [t, v] = make('f64', d); return [`(i64.trunc_sat_f64_u ${t})`, v <= 0 ? 0n : v >= 2 ** 64 ? 2n ** 64n - 1n : BigInt(Math.trunc(v))]; },
    ],
    f64: [(d) => { const [t, v] = make('i64', d); return [`(f64.convert_i64_u ${t})`, Number(v)]; }],
    v128: [
      (d) => { const [name, f] = r.pick(Object.entries(V1)), [a, x] = make('v128', d); return [`(${name} ${a})`, f(x)]; }, (d) => { const [name, f] = r.pick(Object.entries(V2)), [a, x] = make('v128', d), [b, y] = make('v128', d); return [`(${name} ${a} ${b})`, f(x, y)]; },
      (d) => { const [t, v] = make('i32', d); return [`(i8x16.splat ${t})`, Buffer.alloc(16, Number(v & 255n))]; },
      (d) => { const [t, v] = make('i32', d); return [`(i32x4.splat ${t})`, vector(4, Array(4).fill(v))]; },
      (d) => { const [a, x] = make('v128', d), [b, y] = make('i32', d); return [`(i32x4.shl ${a} ${b})`, by(4, (n) => BigInt(n) << (y & 31n))(x)]; },
      (d) => { const [a, x] = make('v128', d), [b, y] = make('v128', d), [c, z] = make('v128', d); return [`(v128.bitselect ${a} ${b} ${c})`, Buffer.from(x.map((n, i) => (n & z[i]) | (y[i] & ~z[i])))]; },
      () => { const at = r(240); return [`(${place(at, 16, 'v128.load')})`, data.subarray(at, at + 16)]; },
      (d) => { const [t, v] = make('v128', d); return [`(block (result v128) (${place(FREE, 16, 'v128.store')} ${t}) (${place(FREE, 16, 'v128.load')}))`, v]; },
    ],
  };
  for (const type of ['i32', 'i64']) special[type].push(
    (d) => { const [name, f] = r.pick(Object.entries(INT[type].unary)), [t, v] = make(type, d); return [`(${type}.${name} ${t})`, f(v)]; },
    ...Array(4).fill((d) => {
      const [name, f] = r.pick(Object.entries(INT[type].binary)), [a, x] = make(type, d), [b, y] = make(type, d), most = unsigned[type](-1n);
      return /div|rem/.test(name) && (y === 0n || y === most) ? [a, x] : [`(${type}.${name} ${a} ${b})`, unsigned[type](f(x, y))]; // those would trap
    }),
    () => { const [name, size] = r.pick(load[type]).split(' '), at = r(248), v = from(+size, at); return [`(${place(at, +size, name)})`, unsigned[type](/_s$/.test(name) ? BigInt.asIntN(size * 8, v) : v)]; },
    (d) => { const [to, back, size] = r.pick(store[type]).split(' '), [t, v] = make(type, d); return [`(block (result ${type}) (${place(FREE, +size, to)} ${t}) (${place(FREE, +size, back)}))`, BigInt.asUintN(size * 8, v)]; });

  /** What does not depend on the type: choices, jumps and variables. The dead code beside them is random too. */
  const flow = [
    (type, d) => { const [a, x] = make(type, d), [b, y] = make(type, d), [c, z] = make('i32', d); return [`(select ${a} ${b} ${c})`, z ? x : y]; },
    (type, d) => { const [a, x] = make(type, d), [b, y] = make(type, d), [c, z] = make('i32', d); return [`(if (result ${type}) ${c} (then ${a}) (else ${b}))`, z ? x : y]; },
    (type, d) => { const [a, x] = make(type, d), [b, y] = make(type, d), [c, z] = make('i32', d); return [`(block $a (result ${type}) (drop (br_if $a ${a} ${c})) ${b})`, z ? x : y]; },
    (type, d) => { const [a, x] = make(type, d), [b] = make(type, d); return [`(block $a (result ${type}) (block $b (nop) (br ${r.pick(['1', '$a'])} ${a})) ${b})`, x]; },
    (type, d) => { const [a, x] = make(type, d), [b] = make(type, d); return [`(block $a (result ${type}) (drop (block $a (result ${type}) (br 1 ${a}))) ${b})`, x]; }, // the inner $a hides the outer one
    (type, d) => { const [a, x] = make(type, d), [b, y] = make(type, d), [c, z] = make('i32', d); return [`(block $a (result ${type}) (block $b (block $c (br_table $b $c ${r.pick(['0', '$c'])} ${c})) (br $a ${a})) ${b})`, z ? x : y]; },
    (type, d) => { const [a, x] = make(type, d), [b] = make(type, d); return [`(block $a (result ${type}) (if $b (block (result i32) (br ${r.pick(['1', '$a'])} ${a})) (then)) ${b})`, x]; }, // a condition is outside its `if`
    (type, d) => { const [a, x] = make(type, d), v = `$v${locals.push(type)}`; return [`(block (result ${type}) (drop (local.tee ${v} ${a})) (local.get ${v}))`, x]; },
    (type, d) => { const [a, x] = make(type, d), [b, y] = make(type, d), [c, z] = make('i32', d), v = `$v${locals.push(type)}`; return [`(block (result ${type}) (local.set ${v} ${a}) (if ${c} (then (local.set ${v} ${b}))) (local.get ${v}))`, z ? y : x]; },
    (type, d) => { const [a, x] = make(type, d); return [`(block (result ${type}) (global.set $${type} ${a}) (global.get $${type}))`, x]; },
  ];
  /** @param {string} type @param {number} depth @returns {[string, any]} */
  const make = (type, depth) => depth <= 0 || !r(9) ? literal[type]() : r(4) ? r.pick(special[type])(depth - 1) : r.pick(flow)(type, depth - 1);
  return make;
}
const head = `(module (memory (export "memory") 1) (data (i32.const 0) "${hex(data)}")
  (global $i32 (mut i32) (i32.const 0)) (global $i64 (mut i64) (i64.const 0)) (global $f64 (mut f64) (f64.const 0)) (global $v128 (mut v128) (v128.const i64x2 0 0))`;
/** a module of `n` functions, each with one random expression, and the values they give */
function randomModule(r, n, depth) {
  const values = [], funcs = Array.from({ length: n }, (_, i) => {
    const locals = [], type = r.pick(['i32', 'i64', 'f64']), [text, value] = expressions(r, locals)(type, depth);
    values.push(value);
    return `(func (export "${i}") (result ${type}) ${locals.map((t, j) => `(local $v${j + 1} ${t})`).join(' ')}\n  ${text})`;
  });
  return { text: `${head}\n${funcs.join('\n')})`, values };
}

const used = new Set();
// in parts, because Bun gives a test five seconds
for (const seed of [5, 15, 25, 35]) test(`random expressions have the value that the specification gives them, seed ${seed}`, () => {
  const r = random(seed);
  for (let i = 0; i < 15; i++) {
    const { text, values } = randomModule(r, 30, 5), wasm = assemble(parse(text)), { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm));
    assert.deepEqual(disassemble(wasm), read(text));
    values.forEach((value, j) => {
      const got = exports[j](), same = typeof value === 'bigint' ? BigInt.asUintN(typeof got === 'bigint' ? 64 : 32, BigInt(got)) === value : Object.is(got, value);
      assert(same, `${got} is not ${value}: ${text.split('\n(func')[j + 1]}`);
    });
    for (const [name] of text.matchAll(/[\w.]+/g)) used.add(name);
  }
});

test("and there is no instruction in the assembler's table that they never try", () => {
  new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)); // where this is not allowed, as in a Worker, they have not run either
  const known = new Set(file('tools/wat.js').toString().match(/\b(?:[if]\d\d(?:x\d+)?|v128|local|global|memory)\.[a-z]\w*/g));
  assert.deepEqual([...known].filter((name) => !used.has(name)), ['memory.copy', 'memory.fill', 'memory.size', 'memory.grow']);
});

test('damaged source is refused, or read alike by both', () => {
  const r = random(6), odd = ['(', ')', '()', '$', '$a', '$b', '0', '1', '-1', '4294967296', '0x', '1.', 'offset=1', 'align=0', 'align=3', '"', '""', 'nop', '(nop)', 'then', '(else)', '(result i32)', '(param i32)', '(local i32)', 'i32', 'func', 'constructor', '(; ;)'];
  let accepted = 0, refused = 0;
  for (let i = 0; i < 1200; i++) {
    const words = randomModule(r, 2, 3).text.match(/"[^"]*"|[()]|[^\s()"]+/g).map((w) => w.length > 300 ? '"abc"' : w);
    for (let n = r(3) ? 1 : 2; n; n--) {
      const at = 1 + r(words.length - 1), other = words[1 + r(words.length - 1)];
      r.pick([() => words.splice(at, 1), () => words.splice(at, 0, other), () => { words[at] = other; }, () => words.splice(at, 0, r.pick(odd)), () => { words[at] = r.pick(odd); }, () => { words[at] = words[at].slice(0, r(9)) + r.pick(['', '0', '-', '_', '$', '=', '.']) + words[at].slice(r(9)); }])();
    }
    const text = words.join(' ');
    let wasm;
    try { wasm = assemble(parse(text)); } catch (error) { assert(error instanceof WatError, `${error.stack}\n${text}`); refused++; continue; }
    assert.deepEqual(disassemble(wasm), read(text), text);
    accepted++;
  }
  assert(accepted > 40 && refused > 400, `${accepted} accepted, ${refused} refused`);
});
