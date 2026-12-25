// Two independent readings of the same module: the binary, decoded by the
// WebAssembly specification's chapter 5, and the text, by its chapter 6. Both
// give one line per definition and per instruction, in the order of the
// binary, with every index, immediate and default written out. If the lines
// are the same, the assembler has encoded what the source says. Nothing here
// comes from tools/wat.js, and it must stay that way.
//   node tests/disassemble.js [lib/inflate.wasm]
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// ---- opcodes, by position: 5.4 -----------------------------------------------

const INT = 'eqz eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u', FLOAT = 'eq ne lt gt le ge';
const INT_OPS = 'clz ctz popcnt add sub mul div_s div_u rem_s rem_u and or xor shl shr_s shr_u rotl rotr', FLOAT_OPS = 'abs neg ceil floor trunc nearest sqrt add sub mul div min max copysign';
const of = (type, names) => names.split(' ').map((name) => `${type}.${name}`).join(' ');
const table = (...runs) => new Map(runs.flatMap(([first, names]) => names.split(' ').map((name, i) => [first + i, name])));
const ONE = table([0x00, 'unreachable nop block loop if else'], [0x0b, 'end br br_if br_table return call'], [0x1a, 'drop select'], [0x20, 'local.get local.set local.tee global.get global.set'],
  [0x28, 'i32.load i64.load f32.load f64.load i32.load8_s i32.load8_u i32.load16_s i32.load16_u i64.load8_s i64.load8_u i64.load16_s i64.load16_u i64.load32_s i64.load32_u'],
  [0x36, 'i32.store i64.store f32.store f64.store i32.store8 i32.store16 i64.store8 i64.store16 i64.store32 memory.size memory.grow i32.const i64.const f32.const f64.const'],
  [0x45, [of('i32', INT), of('i64', INT), of('f32', FLOAT), of('f64', FLOAT), of('i32', INT_OPS), of('i64', INT_OPS), of('f32', FLOAT_OPS), of('f64', FLOAT_OPS)].join(' ')],
  [0xa7, 'i32.wrap_i64 i32.trunc_f32_s i32.trunc_f32_u i32.trunc_f64_s i32.trunc_f64_u i64.extend_i32_s i64.extend_i32_u i64.trunc_f32_s i64.trunc_f32_u i64.trunc_f64_s i64.trunc_f64_u'],
  [0xb2, 'f32.convert_i32_s f32.convert_i32_u f32.convert_i64_s f32.convert_i64_u f32.demote_f64 f64.convert_i32_s f64.convert_i32_u f64.convert_i64_s f64.convert_i64_u f64.promote_f32']);
const AFTER_FC = table([4, 'i64.trunc_sat_f32_s i64.trunc_sat_f32_u i64.trunc_sat_f64_s i64.trunc_sat_f64_u'], [10, 'memory.copy memory.fill']);
const AFTER_FD = table([0, 'v128.load'], [11, 'v128.store v128.const i8x16.shuffle i8x16.swizzle i8x16.splat i16x8.splat i32x4.splat i64x2.splat'], [27, 'i32x4.extract_lane i32x4.replace_lane'], [55, 'i32x4.eq i32x4.ne i32x4.lt_s i32x4.lt_u i32x4.gt_s i32x4.gt_u i32x4.le_s i32x4.le_u i32x4.ge_s i32x4.ge_u'],
  [77, 'v128.not v128.and v128.andnot v128.or v128.xor v128.bitselect v128.any_true'],
  [124, 'i16x8.extadd_pairwise_i8x16_s i16x8.extadd_pairwise_i8x16_u i32x4.extadd_pairwise_i16x8_s i32x4.extadd_pairwise_i16x8_u'],
  [135, 'i16x8.extend_low_i8x16_s i16x8.extend_high_i8x16_s i16x8.extend_low_i8x16_u i16x8.extend_high_i8x16_u i16x8.shl i16x8.shr_s i16x8.shr_u i16x8.add'], [171, 'i32x4.shl i32x4.shr_s i32x4.shr_u i32x4.add'], [149, 'i16x8.mul'], [186, 'i32x4.dot_i16x8_s']);
const TYPES = new Map([[0x7f, 'i32'], [0x7e, 'i64'], [0x7d, 'f32'], [0x7c, 'f64'], [0x7b, 'v128']]);
const KINDS = ['func', 'table', 'memory', 'global'];

// ---- the binary ------------------------------------------------------------------

/** One line for each thing in a wasm binary. Throws at anything it does not know, or that has a shorter encoding. */
export function disassemble(wasm) {
  let at = 0;
  const fail = (what) => { throw new Error(`${what} at byte ${at}`); };
  const byte = () => at < wasm.length ? wasm[at++] : fail('the end');
  const leb = (bits, signed) => {
    let v = 0n, shift = 0n, b, before = 0;
    do { [before, b] = [b, byte()]; v |= BigInt(b & 127) << shift; shift += 7n; } while (b & 128);
    if (shift > 7n && (signed ? (b === 0 && !(before & 64)) || (b === 127 && before & 64) : b === 0)) fail('a number with needless bytes');
    if (signed) v = BigInt.asIntN(Number(shift), v);
    if ((signed ? BigInt.asIntN(bits, v) : BigInt.asUintN(bits, v)) !== v) fail(`a number of more than ${bits} bits`);
    return v;
  };
  const u32 = () => Number(leb(32, false)), hex = (n) => { at += n; return at <= wasm.length ? Buffer.from(wasm.subarray(at - n, at)).toString('hex') : fail('the end'); };
  const list = (one) => Array.from({ length: u32() }, one), type = () => TYPES.get(byte()) ?? fail('an unknown type');
  const zero = () => byte() && fail('not a zero');
  const mem = () => { const log2 = u32(); return ` offset=${u32()} align=${2 ** log2}`; };
  /** instructions up to the `end` that closes them */
  const code = () => {
    const lines = [];
    for (let depth = 1; depth;) {
      const op = byte(), sub = op === 0xfc || op === 0xfd ? u32() : 0, name = (op === 0xfc ? AFTER_FC : op === 0xfd ? AFTER_FD : ONE).get(op >= 0xfc ? sub : op) ?? fail(`unknown instruction ${op} ${sub}`);
      let line = name;
      if (/^(block|loop|if)$/.test(name)) { depth++; if (wasm[at] === 0x40) at++; else line += ` ${type()}`; }
      else if (name === 'end') depth--;
      else if (name === 'br_table') line += ` ${[...list(u32), u32()].join(' ')}`;
      else if (/^(br|br_if|call|local\..*|global\..*)$/.test(name)) line += ` ${u32()}`;
      else if (/^(...|v128)\.(load|store)/.test(name)) line += mem();
      else if (/^memory/.test(name)) { zero(); if (name === 'memory.copy') zero(); }
      else if (/^i..\.const/.test(name)) line += ` ${leb(Number(name.slice(1, 3)), true)}`;
      else if (/\.const$|shuffle/.test(name)) line += ` ${hex({ f32: 4, f64: 8 }[name.slice(0, 3)] ?? 16)}`;
      else if (/_lane$/.test(name)) line += ` ${byte()}`;
      lines.push(line);
    }
    return lines;
  };

  if (hex(8) !== '0061736d01000000') fail('no header');
  let types = [], imported = 0, declared = [], last = 0;
  const out = [];
  while (at < wasm.length) {
    const id = byte(), end = u32() + at;
    if (id && id <= last) fail('sections out of order');
    last = id || last;
    if (id === 1) types = list(() => { if (byte() !== 0x60) fail('not a function type'); return ` (${list(type).join(' ')}) -> (${list(type).join(' ')})`; });
    else if (id === 2) list(() => { const from = `${hex(u32())} ${hex(u32())}`; if (byte()) fail('not a function'); out.push(`import ${imported++} ${from}${types[u32()]}`); });
    else if (id === 3) declared = list(() => types[u32()] ?? fail('no such type'));
    else if (id === 5) list(() => out.push(`memory ${byte() ? `${u32()} ${u32()}` : u32()}`));
    else if (id === 6) list(() => { const t = type(); out.push(`global ${byte() ? 'mut ' : ''}${t}`, ...code()); });
    else if (id === 7) list(() => out.push(`export ${hex(u32())} ${KINDS[byte()]} ${u32()}`));
    else if (id === 8) out.push(`start ${u32()}`);
    else if (id === 10) list((_, i) => {
      const stop = u32() + at;
      out.push(`func ${imported + i}${declared[i] ?? fail('a body without a function')}`, `local ${list(() => { const n = u32(); return Array(n).fill(type()); }).flat().join(' ')}`, ...code());
      if (at !== stop) fail('a function of another size');
    });
    else if (id === 11) list(() => { zero(); out.push('data', ...code(), hex(u32())); });
    else fail(`unknown section ${id}`);
    if (at !== end) fail(`section ${id} of another size`);
  }
  return out;
}

// ---- the text ----------------------------------------------------------------------

/** The same lines from standard WAT with folded instructions, as `node build.js --wat` prints it. */
export function read(text) {
  // Lists are arrays, strings are { hex }, anything else is a word.
  const stack = [[]];
  for (const [word] of text.replace(/"(?:[^"\\]|\\.)*"|;;.*/g, (s) => s[0] === ';' ? '' : s).matchAll(/"(?:[^"\\]|\\.)*"|[()]|[^\s()"]+/g)) {
    if (word === '(') stack.push([]);
    else if (word === ')') { const done = stack.pop(); stack.at(-1).push(done); }
    else stack.at(-1).push(word[0] === '"' ? { hex: Buffer.from(word.slice(1, -1).replace(/\\([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('hex') } : word);
  }
  const fields = stack[0][0].slice(1).filter(Array.isArray), is = (kind) => (node) => node[0] === kind;
  const fail = (what) => { throw new Error(`cannot read ${what}`); };
  /** the index of each $name, and of each number */
  const index = (names) => {
    const ids = names.filter((n) => n?.[0] === '$');
    if (new Set(ids).size < ids.length) fail('two of one name');
    return (ref) => { const i = ref?.[0] === '$' ? names.indexOf(ref) : Number(ref); return i >= 0 && i < names.length ? i : fail(ref); };
  };
  const funcs = [...fields.filter(is('import')).map((f) => f[3]), ...fields.filter(is('func'))], globals = fields.filter(is('global'));
  const func = index(funcs.map((f) => f[1])), global = index(globals.map((g) => g[1]));
  const number = (word) => { const v = word.replace(/^[+-]/, '').replaceAll('_', ''); return word[0] === '-' ? -BigInt(v) : BigInt(v); };
  const words = (nodes, kind) => nodes.filter(is(kind)).flatMap((n) => n.slice(1).filter((w) => w[0] !== '$')), signature = (f) => ` (${words(f, 'param').join(' ')}) -> (${words(f, 'result').join(' ')})`;

  /** @param {(ref: string) => number} local @param {any[]} labels names of the enclosing blocks, outermost first */
  const emit = (nodes, local, labels, out) => {
    const depth = (ref) => { const i = ref[0] === '$' ? labels.toReversed().indexOf(ref) : Number(ref); return i >= 0 && i < labels.length ? i : fail(ref); };
    for (const [name, ...rest] of nodes) {
      if (name === 'block' || name === 'loop' || name === 'if') {
        const inner = [...labels, rest[0]?.[0] === '$' ? rest.shift() : ''], result = rest[0]?.[0] === 'result' ? ` ${rest.shift().slice(1).join(' ')}` : '';
        if (name === 'if') { emit([rest.shift()], local, labels, out); if (rest[0]?.[0] !== 'then' || rest.length > 2 || (rest[1] ?? ['else'])[0] !== 'else') fail('this if'); }
        out.push(name + result);
        if (name === 'if') { emit(rest[0].slice(1), local, inner, out); if (rest[1]) { out.push('else'); emit(rest[1].slice(1), local, inner, out); } }
        else emit(rest, local, inner, out);
        out.push('end');
        continue;
      }
      const words = rest.splice(0, rest.findIndex(Array.isArray) + 1 || Infinity), next = () => words.shift() ?? fail(`${name} without an immediate`);
      if (Array.isArray(words.at(-1))) rest.unshift(words.pop());
      let line = name;
      if (/^br/.test(name)) do line += ` ${depth(next())}`; while (name === 'br_table' && words.length);
      else if (name === 'call') line += ` ${func(next())}`;
      else if (/^local/.test(name)) line += ` ${local(next())}`;
      else if (/^global/.test(name)) line += ` ${global(next())}`;
      else if (/^(...|v128)\.(load|store)/.test(name)) {
        const given = (key, otherwise) => words[0]?.startsWith(key) ? number(next().slice(key.length)) : otherwise, bits = /(?:load|store)(\d+)/.exec(name)?.[1] ?? /\d+/.exec(name)[0];
        line += ` offset=${given('offset=', 0)} align=${given('align=', Number(bits) / 8)}`;
      }
      else if (/^i..\.const/.test(name)) line += ` ${BigInt.asIntN(Number(name.slice(1, 3)), number(next()))}`;
      else if (name === 'f64.const') line += ` ${Buffer.from(Float64Array.of(Number(next())).buffer).toString('hex')}`;
      else if (name === 'v128.const') {
        const [, bits, lanes] = /^i(\d+)x(\d+)$/.exec(next());
        line += ` ${Array.from({ length: lanes }, () => Buffer.from(BigInt.asUintN(bits, number(next())).toString(16).padStart(bits / 4, '0'), 'hex').reverse().toString('hex')).join('')}`;
      }
      else if (/_lane$/.test(name)) line += ` ${next()}`;
      if (words.length) fail(`${name} with ${words}`);
      emit(rest, local, labels, out);
      out.push(line);
    }
    return out;
  };
  const constant = (node) => emit([node], index([]), [''], []).concat('end'), out = [];
  fields.filter(is('import')).forEach((f, i) => out.push(`import ${i} ${f[1].hex} ${f[2].hex}${signature(f[3])}`));
  for (const f of fields.filter(is('memory'))) out.push(`memory ${f.filter((w) => /^\d/.test(w)).join(' ')}`);
  for (const f of globals) { const [type, value] = f.slice(-2); out.push(`global ${Array.isArray(type) ? type.join(' ') : type}`, ...constant(value)); }
  for (const f of fields) { // inline exports stand with what they export
    const kind = f[0], at = { func: funcs, memory: fields.filter(is('memory')), global: globals }[kind]?.indexOf(f);
    if (kind === 'export') out.push(`export ${f[1].hex} ${f[2][0]} ${{ func, global, memory: Number }[f[2][0]](f[2][1])}`);
    else for (const e of f.filter(is('export'))) out.push(`export ${e[1].hex} ${kind} ${at}`);
  }
  for (const f of fields.filter(is('start'))) out.push(`start ${func(f[1])}`);
  for (const f of fields.filter(is('func'))) {
    const names = f.filter((n) => n[0] === 'param' || n[0] === 'local').flatMap(([, ...d]) => d[0]?.[0] === '$' ? [d[0]] : d.map(() => ''));
    const body = f.filter((n) => Array.isArray(n) && !/^(param|result|local|export)$/.test(n[0]));
    out.push(`func ${funcs.indexOf(f)}${signature(f)}`, `local ${words(f, 'local').join(' ')}`, ...emit(body, index(names), [''], []), 'end');
  }
  for (const [, ...f] of fields.filter(is('data'))) { if (f[0][0] === '$') f.shift(); out.push('data', ...constant(f.shift()), f.map((s) => s.hex).join('')); }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let depth = 0;
  for (const line of disassemble(fs.readFileSync(process.argv[2] ?? new URL('../lib/inflate.wasm', import.meta.url)))) {
    if (/^(end|else)\b/.test(line)) depth--;
    console.log('  '.repeat(Math.max(depth, 0)) + line);
    if (/^(global|func|data|block|loop|if|else)\b/.test(line)) depth++;
  }
}
