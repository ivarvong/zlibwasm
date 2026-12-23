// The module with every memory access checked. WebAssembly itself only stops
// what leaves the 192 KiB; this stops a function that leaves the regions it
// has any business in, any read of input that was never written, and any read
// of a byte that nobody has written since the stream began: it could only be
// another stream's.
//
// The source is parsed as usual. Then the address of each load and store goes
// through an imported function first, and memory.copy and memory.fill become
// calls. Everything else is the code that ships.
import fs from 'node:fs';
import { parse, assemble, expand, constants } from '../tools/wat.js';
import { Inflater } from '../lib/index.js';

const source = fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8');
const c = constants(source);

const RES = [c.RES, 40], COUNT = [c.COUNT, 32], OFFS = [c.OFFS, 32], ORDER = [c.ORDER, 19], CSYM = [c.CSYM, 76], LSYM = [c.LSYM, 1152], DSYM = [c.DSYM, 256];
const CLENS = [c.CLENS, 32], STEP = [c.STEP, 16], CRC = [c.CRC, 8192], PERM = [c.PERM, 256], SORTED = [c.SORTED, 576], FOLD = [c.FOLD, c.FHIST + c.FCHUNK];
const CODES = [c.CODES, 4 << 7], LTAB = [c.LTAB, 4 * 2342], DTAB = [c.DTAB, 8 * 402], FLTAB = [c.FLTAB, 4 << 9], FDTAB = [c.FDTAB, 8 << 8], TABLES = [CODES, LTAB, DTAB, FLTAB, FDTAB];
const LENS = [c.LENS, 316 + 15]; // the last run may store 15 bytes too many
const IN = [c.IN, c.IN_SIZE], WB = [c.WB, c.WLIMIT - c.WB];

/** Written when the instance is made, and never again. */
export const CONSTANT = [ORDER, CSYM, LSYM, DSYM, CRC, PERM, STEP, FLTAB, FDTAB];
/** Loads that are wider than what they are for, and the bytes that must be there. The rest may be older than the stream; tests/states.js shows that it makes no difference. */
const NEEDS = {
  'build i64.load': 1,  // eight code lengths, to see whether all are zero
  'build v128.load': 4, // to double a table that is smaller than this
  'decode i64.load': 4, // entries of the literals have only four bytes
  'fast v128.load': 1,  // what a match closer than 16 bytes repeats
};

/** Per function, or function and instruction: the regions it may read, and those it may write. */
const POLICY = {
  begin: [[IN], [IN]],
  cursor: [[], [RES]],
  report: [[], [RES]],
  crc32: [[FOLD, IN, WB], [FOLD]],
  crctab: [[CRC, FOLD, IN, WB], []],
  crcbyte: [[CRC], []],
  adler32: [[IN, WB], []],
  build: [[LENS, CLENS, COUNT, OFFS, SORTED, ...TABLES], [COUNT, OFFS, SORTED, ...TABLES]],
  put: [[CSYM, LSYM, DSYM], TABLES],
  pair: [[LENS, COUNT, LTAB], [COUNT, LTAB]],
  decode: [[LTAB, DTAB], []],
  init: [[CRC], [CRC, CSYM, LSYM, DSYM, PERM, STEP, LENS]],
  // the functions below do several things, so here the instruction says which one it is at
  'lengths i64.load': [[IN], []],   // refill
  'lengths i32.load': [[CODES], []],
  'lengths i32.load8_u': [[[c.LENS - 1, 316]], []], // the length before; for the first one nothing looks at it
  'lengths v128.store': [[], [LENS]],
  'fast i64.load': [[IN, DTAB], []],
  'fast i64.load32_u': [[LTAB], []],
  'fast i32.load8_u': [[STEP], []],
  'fast i32.store16': [[], [WB]],
  'fast v128.load': [[WB, PERM], []], // a match comes from the output, not the input
  'fast v128.store': [[], [WB]],
  'step i64.load': [[IN], []],
  'step i64.load8_u': [[IN], []],
  'step i32.load8_u': [[WB, ORDER, LENS], []],
  'step i32.store8': [[], [WB, CLENS]],
  'step memory.copy': [[IN, WB, FLTAB, FDTAB], [WB, LTAB, DTAB]],
  'step memory.fill': [[], [CLENS]],
};

const SIZE = { 'i32.load': 4, 'i32.load8_u': 1, 'i32.load16_u': 2, 'i64.load': 8, 'i64.load8_u': 1, 'i64.load32_u': 4, 'v128.load': 16, 'i32.store': 4, 'i32.store8': 1, 'i32.store16': 2, 'i64.store': 8, 'v128.store': 16 };

/** The module with its variable globals exported under their names. */
export function open(module) {
  for (const [kind, name, type] of [...module]) if (kind === 'global' && type[0] === 'mut') module.push(...parse(`(export "${name.slice(1)}" (global ${name}))`));
  return module;
}

const isList = Array.isArray, list = (...items) => Object.assign(items, { line: 0 });

/**
 * An Inflater on the checked module, its exports, and how many accesses were checked so far.
 * What this does not show: an access to the wrong place within a region that
 * the instruction may touch. That is for the comparison with zlib to find.
 */
export function boundsChecked(policy = POLICY) {
  const tree = parse(expand(source)), module = open(tree[0]);
  /** the places checked, as "function instruction" @type {string[]} */ const places = [];
  const place = (fn, op) => { const name = `${fn} ${op}`, i = places.indexOf(name); return i < 0 ? places.push(name) - 1 : i; };
  const i32 = (n) => list('i32.const', String(n));
  const visit = (node, fn) => {
    if (!isList(node)) return node;
    const [op, ...rest] = node.map((n) => visit(n, fn));
    if (/^(i32|i64|v128)\.(load|store)/.test(op)) {
      if (!SIZE[op]) throw new Error(`${op} is not in SIZE`);
      const offset = rest.find((x) => /^offset=/.test(x))?.slice(7) ?? '0', at = rest.findIndex(isList);
      rest[at] = list('call', '$check', rest[at], i32(offset), i32(SIZE[op]), i32(place(fn, op) * 2 + /store/.test(op)));
    }
    if (op === 'memory.copy' || op === 'memory.fill') return Object.assign(['call', op === 'memory.copy' ? '$copy' : '$fill', ...rest, i32(place(fn, op))], { line: node.line });
    return Object.assign([op, ...rest], { line: node.line });
  };
  module.forEach((field, i) => {
    if (field[0] !== 'func') return;
    module[i] = visit(field, field.slice(1).find((x) => x[0] === '$')?.slice(1) ?? String(field.find((x) => x[0] === 'export')[1]));
  });
  const func = (name, params, ...result) => parse(`(import "check" "${name}" (func $${name} (param ${params}) ${result}))`)[0];
  module.splice(2, 0, func('check', 'i32 i32 i32 i32', '(result i32)'), func('copy', 'i32 i32 i32 i32'), func('fill', 'i32 i32 i32 i32'));

  const stats = { checked: 0 }, written = new Uint8Array(c.WLIMIT).fill(1);
  let memory, exports;
  const rules = places.map((name) => policy[name] ?? policy[name.split(' ')[0]] ?? [[], []]), needs = places.map((name) => NEEDS[name] ?? Infinity);
  const allow = (at, size, which, write) => {
    stats.checked++;
    if (size === 0) return;
    const ok = rules[which][write].some(([start, length]) => at >= start && at + size <= start + length);
    const unwritten = !write && ok && at + size > c.IN && at < c.IN_END && at + size > exports?.iend.value;
    if (!ok || unwritten) throw new RangeError(`$${places[which]} ${write ? 'writes' : 'reads'} ${size} bytes at 0x${at.toString(16)}`);
    const end = at + (write ? size : Math.min(size, needs[which]));
    if (write) for (let i = at; i < end; i++) written[i] = 1;
    else for (let i = at; i < end; i++) if (written[i] === 0) throw new RangeError(`$${places[which]} reads the byte at 0x${i.toString(16)}, which this stream has not written`);
  };
  const imports = { check: {
    check(at, offset, size, how) { allow((at >>> 0) + (offset >>> 0), size, how >> 1, how & 1); return at; },
    copy(to, from, n, which) { allow(from >>> 0, n >>> 0, which, 0); allow(to >>> 0, n >>> 0, which, 1); bytes().copyWithin(to, from, from + n); },
    fill(to, value, n, which) { allow(to >>> 0, n >>> 0, which, 1); bytes().fill(value, to, to + n); },
  } };
  // The start function runs before there is an instance to take the memory
  // from, so it becomes an export and is called afterwards.
  const start = module.findIndex((f) => f[0] === 'start'), [, init] = module.splice(start, 1)[0];
  module.push(list('export', Buffer.from('init'), list('func', init)));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(assemble(tree)), imports);
  exports = instance.exports;
  const bytes = () => (memory ??= new Uint8Array(exports.memory.buffer));
  exports.init();
  const { ip, iend, fixed } = exports, wasm = {
    ...exports,
    commit(n) { const at = iend.value, rc = exports.commit(n); written.fill(1, at, iend.value); return rc; },
    start(...args) {
      const rc = exports.start(...args);
      written.fill(0);
      const kept = fixed.value ? [LTAB, DTAB] : [], nobodys = [c.LENS - 1, 1]; // a fixed code from before is still the fixed code
      for (const [at, length] of [...CONSTANT, ...kept, nobodys, [ip.value, iend.value - ip.value]]) written.fill(1, at, at + length);
      return rc;
    },
  };
  return { inflater: new Inflater(wasm), wasm, stats };
}
boundsChecked.policy = POLICY;
