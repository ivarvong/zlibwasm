// The module with every memory access checked. WebAssembly itself only stops
// what leaves the 192 KiB; this stops a function that leaves the regions it
// has any business in, and any read of input that was never written.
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
const isList = Array.isArray, list = (...items) => Object.assign(items, { line: 0 });

/**
 * An Inflater on the checked module, and how many accesses were checked so far.
 * What this does not show: an access to the wrong place within a region that
 * the instruction may touch. That is for the comparison with zlib to find.
 */
export function boundsChecked(policy = POLICY) {
  const tree = parse(expand(source)), module = tree[0];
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
  module.push(...parse('(export "iend" (global $iend))'));

  const stats = { checked: 0 };
  let memory, exports;
  const rules = places.map((name) => policy[name] ?? policy[name.split(' ')[0]] ?? [[], []]);
  const allow = (at, size, which, write) => {
    stats.checked++;
    if (size === 0) return;
    const ok = rules[which][write].some(([start, length]) => at >= start && at + size <= start + length);
    const unwritten = !write && ok && at + size > c.IN && at < c.IN_END && at + size > exports?.iend.value;
    if (!ok || unwritten) throw new RangeError(`$${places[which]} ${write ? 'writes' : 'reads'} ${size} bytes at 0x${at.toString(16)}`);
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
  return { inflater: new Inflater(exports), stats };
}
boundsChecked.policy = POLICY;
