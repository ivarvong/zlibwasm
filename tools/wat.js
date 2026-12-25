// A small WebAssembly text assembler: WAT in, wasm bytes out, no dependencies.
//
// It does what it says and nothing more. There is no optimiser: every
// instruction in the source becomes one instruction in the binary, so the
// .wat files are an exact description of what ships.
//
// Supported: one module; folded instructions only, `(op immediates operands)`;
// line comments; functions, globals, one memory, active data segments,
// function imports, inline or separate exports, a start function; and the
// instructions in OPS.
// Indices are decimal, floats too. Anything else is a syntax error with a line number. Stack typing is left to
// the engine: WebAssembly.Module validates the result.

/** Thrown for anything the assembler does not accept. */
export class WatError extends Error {
  constructor(message, line) { super(`line ${line}: ${message}`); this.name = 'WatError'; this.line = line; }
}

// ---- text to tree --------------------------------------------------------
// A list is an Array with a `.line`; an atom is a string; a string literal is
// a Buffer of its bytes.

const TOKEN = /[ \t\r\n]+|;;[^\n]*|([()])|"((?:[^"\\\p{Cc}]|\\.)*)"|([\w!#$%&'*+\-./:<=>?@\\^`|~]+)/uy;

/** Every token with its line, blanks and comments included: [all, paren, string, atom, line] */
function* tokens(text) {
  let line = 1, touching = false;
  TOKEN.lastIndex = 0;
  for (let at = 0; at < text.length;) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(text);
    if (!m) throw new WatError(`unexpected ${JSON.stringify(text[at])}`, line);
    const [all, paren, string, atom] = m, word = string !== undefined || atom !== undefined;
    if (word && touching) throw new WatError(`expected a blank before ${all}`, line);
    yield [all, paren, string, atom, line];
    touching = word;
    at += all.length;
    line += all.split('\n').length - 1;
  }
}

export function parse(text) {
  const top = Object.assign([], { line: 1 }), stack = [top];
  for (const [, paren, string, atom, line] of tokens(text)) {
    const node = stack[stack.length - 1];
    if (paren === '(') { const list = Object.assign([], { line }); node.push(list); stack.push(list); }
    else if (paren === ')') { if (stack.length === 1) throw new WatError('unmatched )', line); stack.pop(); }
    else if (string !== undefined) node.push(unescape(string, line));
    else if (atom !== undefined) node.push(atom);
  }
  if (stack.length > 1) throw new WatError('unclosed (', stack[stack.length - 1].line);
  return top;
}

const ESCAPES = { t: 9, n: 10, r: 13, '"': 34, "'": 39, '\\': 92 };
function unescape(s, line) {
  return Buffer.concat([...s.matchAll(/\\([0-9a-fA-F]{2})|\\(.)|[^\\]+/gsu)].map(([all, hex, char]) => {
    if (hex) return Buffer.from(hex, 'hex');
    if (char && !Object.hasOwn(ESCAPES, char)) throw new WatError(`bad escape \\${char}`, line);
    return char ? Buffer.of(ESCAPES[char]) : Buffer.from(all);
  }));
}

// ---- named constants ------------------------------------------------------
// The one extension to WAT. `(@const NAME expr)` on a line of its own defines
// NAME, in capitals; an expr is a sum of products of numbers and earlier names,
// without spaces, and may stand wherever an integer may, also behind `offset=`
// and `align=`.

const NAME = '[A-Z][A-Z0-9_]*', PRODUCT = `(?:\\d\\w*|${NAME})(?:\\*(?:\\d\\w*|${NAME}))*`, SUM = `-?${PRODUCT}(?:[+-]${PRODUCT})*`;
const DEFINITION = new RegExp(`^\\(@const +(${NAME}) +(${SUM})\\)(?=[ \\t]*(?:;;.*)?$)`, 'gm');
const USE = /^(offset=|align=)?(-?(?:\d\w*[*+-])*[A-Z].*)$/; // has a name where a term starts, sound or not

/** The named constants of a source text. */
export function constants(text) {
  const consts = Object.create(null), definitions = new Map([...text.matchAll(DEFINITION)].map((m) => [m.index, m]));
  for (const { index } of text.matchAll(/^[^;\n]*?\(@const/gm)) {
    const line = text.slice(0, index).split('\n').length, [, name, expr] = definitions.get(index) ?? [];
    if (!name) throw new WatError('expected (@const NAME expression) on a line of its own', line);
    if (name in consts) throw new WatError(`duplicate constant ${name}`, line);
    consts[name] = evaluate(expr, consts, line);
  }
  return consts;
}
function evaluate(expr, consts, line) {
  if (!new RegExp(`^${SUM}$`).test(expr)) throw new WatError(`cannot evaluate ${expr}`, line);
  let sum = 0n; // exact, however large the products are
  for (const [, sign, product] of expr.matchAll(/([+-]?)([\w*]+)/g)) {
    const v = product.split('*').map((t) => {
      if (/^\d/.test(t)) return BigInt.asUintN(32, integer(t, 32, line));
      if (!(t in consts)) throw new WatError(`cannot evaluate ${expr}`, line);
      return BigInt(consts[t]);
    }).reduce((a, b) => a * b);
    sum += sign === '-' ? -v : v;
  }
  if (!Number.isSafeInteger(Number(sum))) throw new WatError(`cannot evaluate ${expr}`, line);
  return Number(sum);
}
/** Replaces named constants by their values, which leaves standard WAT. */
export function expand(text) {
  const consts = constants(text);
  let out = '';
  for (const [all, , , atom, line] of tokens(text.replace(DEFINITION, (_, n) => `;; ${n} = ${consts[n]}`))) {
    const m = atom && USE.exec(atom);
    out += m ? (m[1] ?? '') + evaluate(m[2], consts, line) : all;
  }
  return out;
}

// ---- numbers -------------------------------------------------------------

/** unsigned LEB128 */
export function uleb(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`${n} is not an unsigned integer`);
  const out = [];
  do { const b = n % 128; n = Math.floor(n / 128); out.push(n ? b | 128 : b); } while (n);
  return out;
}
/** signed LEB128 of a BigInt */
export function sleb(n) {
  const out = [];
  for (;;) {
    const b = Number(n & 127n); n >>= 7n;
    if ((n === 0n && !(b & 64)) || (n === -1n && (b & 64))) { out.push(b); return out; }
    out.push(b | 128);
  }
}
function integer(atom, bits, line) {
  const m = typeof atom === 'string' && /^([+-]?)(0x[0-9a-fA-F]+(?:_[0-9a-fA-F]+)*|[0-9]+(?:_[0-9]+)*)$/.exec(atom);
  if (!m) throw new WatError(`expected an integer, got ${show(atom)}`, line);
  const v = BigInt(m[2].replaceAll('_', '')) * (m[1] === '-' ? -1n : 1n);
  if (v < -(1n << BigInt(bits - 1)) || v >= 1n << BigInt(bits)) throw new WatError(`${atom} does not fit in i${bits}`, line);
  return BigInt.asIntN(bits, v);
}
/** an integer in 0..most @returns {number} */
function count(atom, most, line) {
  const n = /^[+-]/.test(atom) ? NaN : Number(BigInt.asUintN(32, integer(atom, 32, line)));
  if (!(n <= most)) throw new WatError(`expected a number up to ${most}, got ${show(atom)}`, line);
  return n;
}
/** Decimal notation only; the hexadecimal one, inf and nan are not needed here. */
function float(atom, line) {
  if (typeof atom !== 'string' || !/^[+-]?\d+(\.\d*)?([eE][+-]?\d+)?$/.test(atom)) throw new WatError(`expected a decimal number, got ${show(atom)}`, line);
  if (!Number.isFinite(Number(atom))) throw new WatError(`${atom} does not fit in f64`, line);
  return Number(atom);
}
const show = (x) => Array.isArray(x) ? `(${show(x[0])} ...)` : Buffer.isBuffer(x) ? 'a string' : String(x);

// ---- instructions --------------------------------------------------------
// name -> [kind of immediate, opcode bytes, natural alignment or number of lanes]

const TYPE = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b };
const OPS = {
  unreachable: ['', [0x00]], nop: ['', [0x01]], return: ['', [0x0f]], drop: ['', [0x1a]], select: ['', [0x1b]],
  br: ['label', [0x0c]], br_if: ['label', [0x0d]], br_table: ['labels', [0x0e]], call: ['func', [0x10]],
  'local.get': ['local', [0x20]], 'local.set': ['local', [0x21]], 'local.tee': ['local', [0x22]],
  'global.get': ['global', [0x23]], 'global.set': ['global', [0x24]],
  'i32.const': ['i32', [0x41]], 'i64.const': ['i64', [0x42]], 'f64.const': ['f64', [0x44]], 'v128.const': ['v128', [0xfd, 12]],
  'memory.copy': ['', [0xfc, 10, 0, 0]], 'memory.fill': ['', [0xfc, 11, 0]], 'memory.size': ['', [0x3f, 0]], 'memory.grow': ['', [0x40, 0]],
  'i32x4.extract_lane': ['lane', [0xfd, 27], 4],
};
const memory = (table) => { for (const [name, op, align] of table) OPS[name] = ['mem', [].concat(op), align]; };
memory([
  ['i32.load', 0x28, 4], ['i64.load', 0x29, 8], ['i32.load8_s', 0x2c, 1], ['i32.load8_u', 0x2d, 1], ['i32.load16_s', 0x2e, 2], ['i32.load16_u', 0x2f, 2],
  ['i64.load8_u', 0x31, 1], ['i64.load16_u', 0x33, 2], ['i64.load32_u', 0x35, 4],
  ['i32.store', 0x36, 4], ['i64.store', 0x37, 8], ['i32.store8', 0x3a, 1], ['i32.store16', 0x3b, 2],
  ['v128.load', [0xfd, 0], 16], ['v128.store', [0xfd, 11], 16],
]);
const plain = (first, names, prefix = []) => names.split(' ').forEach((n, i) => { if (n !== '-') OPS[n] = ['', [...prefix, ...(prefix.length ? uleb(first + i) : [first + i])]]; });
plain(0x45, 'i32.eqz i32.eq i32.ne i32.lt_s i32.lt_u i32.gt_s i32.gt_u i32.le_s i32.le_u i32.ge_s i32.ge_u');
plain(0x50, 'i64.eqz i64.eq i64.ne i64.lt_s i64.lt_u i64.gt_s i64.gt_u i64.le_s i64.le_u i64.ge_s i64.ge_u');
plain(0x61, 'f64.eq f64.ne f64.lt f64.gt f64.le f64.ge');
plain(0x67, 'i32.clz i32.ctz i32.popcnt i32.add i32.sub i32.mul i32.div_s i32.div_u i32.rem_s i32.rem_u i32.and i32.or i32.xor i32.shl i32.shr_s i32.shr_u i32.rotl i32.rotr');
plain(0x79, 'i64.clz i64.ctz i64.popcnt i64.add i64.sub i64.mul i64.div_s i64.div_u i64.rem_s i64.rem_u i64.and i64.or i64.xor i64.shl i64.shr_s i64.shr_u i64.rotl i64.rotr');
plain(0xa7, 'i32.wrap_i64');
plain(0xac, 'i64.extend_i32_s i64.extend_i32_u');
plain(0xba, 'f64.convert_i64_u');
plain(7, 'i64.trunc_sat_f64_u', [0xfc]);
plain(14, 'i8x16.swizzle i8x16.splat - i32x4.splat', [0xfd]);
plain(58, 'i32x4.lt_u - - - i32x4.le_u - i32x4.ge_u', [0xfd]);
plain(78, 'v128.and - v128.or v128.xor v128.bitselect', [0xfd]);
plain(124, 'i16x8.extadd_pairwise_i8x16_s i16x8.extadd_pairwise_i8x16_u', [0xfd]);
plain(127, 'i32x4.extadd_pairwise_i16x8_u', [0xfd]);
plain(137, 'i16x8.extend_low_i8x16_u i16x8.extend_high_i8x16_u', [0xfd]);
plain(142, 'i16x8.add', [0xfd]);
plain(149, 'i16x8.mul', [0xfd]);
plain(171, 'i32x4.shl - - i32x4.add', [0xfd]);
plain(186, 'i32x4.dot_i16x8_s', [0xfd]);

// ---- module --------------------------------------------------------------

const bytes = (s) => [...uleb(s.length), ...s];
const vector = (items) => [...uleb(items.length), ...items.flat()];
const isId = (x) => typeof x === 'string' && /^\$./.test(x);

/** An index space: declaration order gives the number, a $name is an alias. */
class Space {
  constructor(kind) { this.kind = kind; this.names = new Map(); this.size = 0; }
  add(id, line) {
    if (id) { if (this.names.has(id)) throw new WatError(`duplicate ${this.kind} ${id}`, line); this.names.set(id, this.size); }
    return this.size++;
  }
  get(ref, line) {
    const i = isId(ref) ? this.names.get(ref) : typeof ref === 'string' && /^\d+$/.test(ref) ? Number(ref) : undefined;
    if (i === undefined || i >= this.size) throw new WatError(`unknown ${this.kind} ${show(ref)}`, line);
    return i;
  }
}

/**
 * Assemble a parsed module (see `parse`) into a Uint8Array.
 * `names: true` adds the name section, for profilers and stack traces.
 */
export function assemble(tree, { names = false } = {}) {
  if (tree.length !== 1 || tree[0][0] !== 'module') throw new WatError('expected one (module ...)', 1);
  const funcs = new Space('function'), globals = new Space('global'), memories = new Space('memory');
  const types = [], imports = [], defined = [], limits = [], globalDefs = [], exports = [], data = [];
  let start;

  // First pass: give every definition its index, so that bodies can refer forward.
  for (const field of tree[0].slice(isId(tree[0][1]) ? 2 : 1)) {
    if (!Array.isArray(field)) throw new WatError(`expected a field, got ${show(field)}`, tree[0].line);
    const { line } = field, kind = field[0];
    let rest = field.slice(1);
    const id = isId(rest[0]) ? rest.shift() : undefined;
    /** the end of the field, unless there is more of it */
    const over = (items = rest) => { if (items.length) throw new WatError(`unexpected ${show(items[0])}`, line); };
    const string = (x) => { if (!Buffer.isBuffer(x)) throw new WatError(`expected a string, got ${show(x)}`, line); return x; };
    const inlineExports = (code, index) => { while (rest[0]?.[0] === 'export') { const [, name, ...more] = rest.shift(); over(more); exports.push([...bytes(string(name)), code, ...uleb(index)]); } };
    if (kind === 'import') {
      const [mod, name, desc] = rest.splice(0, 3);
      over();
      if (desc?.[0] !== 'func') throw new WatError('only function imports are supported', line);
      if (id) throw new WatError(`unexpected ${id}`, line);
      if (defined.length || memories.size || globals.size) throw new WatError('imports must come first', line);
      const fid = isId(desc[1]) ? desc[1] : undefined;
      funcs.add(fid, line);
      const sig = signature(desc.slice(fid ? 2 : 1), line);
      over([...sig.rest, ...sig.locals]);
      imports.push([...bytes(string(mod)), ...bytes(string(name)), 0, ...uleb(typeIndex(sig))]);
    } else if (kind === 'func') {
      inlineExports(0, funcs.add(id, line));
      const sig = signature(rest, line);
      defined.push({ id, line, sig, body: sig.rest, type: typeIndex(sig) });
    } else if (kind === 'memory') {
      inlineExports(2, memories.add(id, line));
      if (memories.size > 1) throw new WatError('only one memory is supported', line);
      const pages = rest.splice(0, 2).map((n) => count(n, 65536, line));
      over();
      if (!(pages[0] <= (pages[1] ?? 65536))) throw new WatError('expected (memory least most)', line);
      limits.push([pages.length - 1, ...pages.flatMap(uleb)]);
    } else if (kind === 'global') {
      inlineExports(3, globals.add(id, line));
      const [type, value] = rest.splice(0, 2), mutable = Array.isArray(type) && type[0] === 'mut';
      over(mutable ? [...rest, ...type.slice(2)] : rest);
      globalDefs.push([valtype(mutable ? type[1] : type, line), mutable ? 1 : 0, ...new Body(new Space('local'), line).code([value])]);
    } else if (kind === 'export') {
      if (id) throw new WatError(`unexpected ${id}`, line);
      const [name, desc] = rest.splice(0, 2), [code, space] = Array.isArray(desc) && new Map([['func', [0, funcs]], ['memory', [2, memories]], ['global', [3, globals]]]).get(desc[0]) || [];
      if (!space) throw new WatError('expected (export "name" (func, memory or global ...))', line);
      over([...rest, ...desc.slice(2)]);
      exports.push(() => [...bytes(string(name)), code, ...uleb(space.get(desc[1], line))]);
    } else if (kind === 'data') {
      data.push([0, ...new Body(new Space('local'), line).code([rest[0]]), ...bytes(Buffer.concat(rest.slice(1).map(string)))]);
    } else if (kind === 'start') {
      if (start) throw new WatError('only one start function is allowed', line);
      start = [id ?? rest.shift(), line];
      over();
    } else throw new WatError(`unsupported field ${show(kind)}`, line);
  }

  function valtype(name, line) { if (typeof name !== 'string' || !Object.hasOwn(TYPE, name)) throw new WatError(`unknown type ${show(name)}`, line); return TYPE[name]; }

  // (param $a i32) (param i32 i32) (result i32) (local $b i64) body...
  function signature(items, line) {
    const params = [], results = [], locals = [], space = new Space('local');
    let i = 0;
    for (const [kind, into] of [['param', params], ['result', results], ['local', locals]]) {
      for (; items[i]?.[0] === kind; i++) {
        const [, ...decl] = items[i], id = isId(decl[0]) && kind !== 'result' ? decl.shift() : undefined;
        if (id && decl.length !== 1) throw new WatError(`expected one type for ${id}`, line);
        for (const t of decl) { into.push(valtype(t, line)); if (kind !== 'result') space.add(id, line); }
      }
    }
    return { params, results, locals, space, rest: items.slice(i) };
  }
  function typeIndex({ params, results }) {
    const t = [0x60, ...vector(params), ...vector(results)], key = t.join();
    const at = types.findIndex((u) => u.join() === key);
    return at >= 0 ? at : types.push(t) - 1;
  }

  /** Encodes instructions. `labels` is the stack of enclosing block names, innermost first. */
  function Body(space, line) {
    let labels = [];
    const out = [];
    const block = (opcode, node, i, emit) => {
      const outer = labels;
      labels = [isId(node[i]) ? node[i++] : undefined, ...labels];
      const typed = Array.isArray(node[i]) && node[i][0] === 'result';
      if (typed && node[i].length !== 2) throw new WatError('a block has at most one result', node.line);
      const result = typed ? valtype(node[i++][1], node.line) : 0x40;
      return [opcode, result, () => { emit(i); out.push(0x0b); labels = outer; }];
    };
    const label = (ref, line) => {
      const depth = typeof ref === 'string' && /^\d+$/.test(ref) ? Number(ref) : labels.indexOf(ref);
      if (depth < 0 || depth > labels.length) throw new WatError(`unknown label ${show(ref)}`, line);
      return uleb(depth);
    };
    const seq = (nodes) => nodes.forEach(one);
    function one(node) {
      if (!Array.isArray(node)) throw new WatError(`expected a folded instruction, got ${show(node)}`, line);
      line = node.line;
      const name = node[0];
      if (name === 'block' || name === 'loop') {
        const [op, type, body] = block(name === 'block' ? 0x02 : 0x03, node, 1, (i) => seq(node.slice(i)));
        out.push(op, type); return body();
      }
      if (name === 'if') { // (if $label? (result t)? condition (then ...) (else ...)?)
        const outer = labels;
        const [op, type, body] = block(0x04, node, 1, (i) => {
          const [then, otherwise] = node.slice(i + 1);
          if (then?.[0] !== 'then' || (otherwise && otherwise[0] !== 'else') || node.length > i + 3) throw new WatError('expected (if condition (then ...) (else ...))', node.line);
          seq(then.slice(1));
          if (otherwise) { out.push(0x05); seq(otherwise.slice(1)); }
        });
        const inner = labels; labels = outer; // the condition is outside the block
        one(node[1 + isId(node[1]) + (node[1 + isId(node[1])]?.[0] === 'result')]);
        labels = inner; out.push(op, type); return body();
      }
      if (typeof name !== 'string' || !Object.hasOwn(OPS, name)) throw new WatError(`unknown instruction ${show(name)}`, line);
      const [kind, opcode, align] = OPS[name], imm = [];
      let i = 1;
      const at = node.line;
      if (kind === 'mem') {
        const given = (key, most, otherwise) => typeof node[i] === 'string' && node[i].startsWith(`${key}=`) ? count(node[i++].slice(key.length + 1), most, at) : otherwise;
        const offset = given('offset', 2 ** 32 - 1, 0), alignment = given('align', 2 ** 32 - 1, align), log2 = Math.log2(alignment);
        if (alignment < 1 || log2 % 1 || alignment > align) throw new WatError(`bad alignment ${alignment}`, at);
        imm.push(log2, ...uleb(offset));
      } else if (kind === 'labels') {
        const refs = [];
        while (typeof node[i] === 'string') refs.push(label(node[i++], at));
        if (!refs.length) throw new WatError('br_table needs a label', at);
        imm.push(...uleb(refs.length - 1), ...refs.flat());
      } else if (kind === 'v128') {
        const m = /^i(8|16|32|64)x([1-9]\d*)$/.exec(node[i++]), size = m && m[1] / 8;
        if (!m || size * m[2] !== 16) throw new WatError('bad v128 shape', at);
        for (let lane = 0; lane < m[2]; lane++) {
          let v = BigInt.asUintN(64, integer(node[i++], size * 8, at));
          for (let b = 0; b < size; b++, v >>= 8n) imm.push(Number(v & 255n));
        }
      } else if (kind) {
        const arg = node[i++];
        if (Array.isArray(arg) || arg === undefined) throw new WatError(`${name} needs an immediate`, at);
        if (kind === 'label') imm.push(...label(arg, at));
        else if (kind === 'func') imm.push(...uleb(funcs.get(arg, at)));
        else if (kind === 'local') imm.push(...uleb(space.get(arg, at)));
        else if (kind === 'global') imm.push(...uleb(globals.get(arg, at)));
        else if (kind === 'lane') imm.push(count(arg, align - 1, at));
        else if (kind === 'f64') imm.push(...new Uint8Array(Float64Array.of(float(arg, at)).buffer));
        else imm.push(...sleb(integer(arg, kind === 'i32' ? 32 : 64, at)));
      }
      seq(node.slice(i));
      out.push(...opcode, ...imm);
    }
    this.code = (nodes) => { seq(nodes); out.push(0x0b); return out; };
  }

  const codes = defined.map(({ line, sig, body }) => {
    const runs = []; // locals are declared as runs of one type
    for (const t of sig.locals) if (runs.at(-1)?.[1] === t) runs.at(-1)[0]++; else runs.push([1, t]);
    const code = [...vector(runs.map(([n, t]) => [...uleb(n), t])), ...new Body(sig.space, line).code(body)];
    return [...uleb(code.length), ...code];
  });
  const section = (id, items) => items.length ? [id, ...bytes(vector(items))] : [];
  const out = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, types), ...section(2, imports), ...section(3, defined.map((f) => uleb(f.type))),
    ...section(5, limits), ...section(6, globalDefs), ...section(7, exports.map((e) => typeof e === 'function' ? e() : e)),
    ...(start ? [8, ...bytes(uleb(funcs.get(...start)))] : []),
    ...section(10, codes), ...section(11, data),
  ];
  if (names) {
    const list = (space) => vector([...space.names].map(([id, i]) => [...uleb(i), ...bytes(Buffer.from(id.slice(1)))]));
    const sub = (id, body) => [id, ...bytes(body)];
    const locals = vector(defined.map((f, i) => [...uleb(imports.length + i), ...list(f.sig.space)]));
    const module = isId(tree[0][1]) ? sub(0, bytes(Buffer.from(tree[0][1].slice(1)))) : [];
    out.push(0, ...bytes([...bytes(Buffer.from('name')), ...module, ...sub(1, list(funcs)), ...sub(2, locals), ...sub(7, list(globals))]));
  }
  return Uint8Array.from(out);
}
