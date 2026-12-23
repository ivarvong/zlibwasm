// The module with a counter on every path, for two questions about a stream:
// which paths does it take, and how much work is it?
//
// The source is parsed as usual. Every place where control can go two ways gets
// a counter for each: the arms of an `if`, a `br_if` that is taken or not, the
// states of `step`, the rounds of a loop, and both answers of every comparison
// and `select`, in which this code hides many of its decisions. Three more for each
// comparison say how often the two sides were equal or one apart, because that is where
// mistakes are made. The counters are in a page of memory behind the module's own three.
// The rest is the code that ships.
//
// Work is counted in operations: one for every instruction, but none for
// constants and for those that only name or move a value, and one for each 16
// bytes of a memory.copy or memory.fill. That does not depend on the machine.
import fs from 'node:fs';
import { parse, assemble, expand, constants } from '../tools/wat.js';
import { Inflater } from '../lib/index.js';

const source = fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8');
/** the named constants of the source */
export const constant = constants(source);
const c = constant, isList = Array.isArray;

// The page behind the module: the last state and the bytes copied; how often each state followed each other; the counters
const PAGE = c.PAGES * 65536, STATES = c.ST_DONE + 1, PAIRS = 2, PROBES = PAIRS + STATES * STATES;
const cell = (i) => `(i32.const ${PAGE + 4 * i})`, add = (at, n) => `(i32.store ${at} (i32.add (i32.load ${at}) ${n}))`;
const HELPERS = `
  (func $copy (param $to i32) (param $from i32) (param $n i32) ${add(cell(1), '(local.get $n)')} (memory.copy (local.get $to) (local.get $from) (local.get $n)))
  (func $fill (param $to i32) (param $byte i32) (param $n i32) ${add(cell(1), '(local.get $n)')} (memory.fill (local.get $to) (local.get $byte) (local.get $n)))
  (func $state (param $st i32) (result i32) (local $at i32)
    (local.set $at (i32.add ${cell(PAIRS)} (i32.shl (i32.add (i32.mul (i32.load ${cell(0)}) (i32.const ${STATES})) (local.get $st)) (i32.const 2))))
    ${add('(local.get $at)', '(i32.const 1)')} (i32.store ${cell(0)} (local.get $st)) (local.get $st))
  (export "state" (global $st)) (export "fixed" (global $fixed))`;

/** The comparison `op`, that also counts at $at if $a is $b-1, $b or $b+1. */
const near = (op) => {
  const type = op.slice(0, 3), apart = `(${type}.add (${type}.sub (local.get $a) (local.get $b)) (${type}.const 1))`, wrapped = type === 'i64' ? `(i32.wrap_i64 ${apart})` : apart;
  return `(func $${op} (param $a ${type}) (param $b ${type}) (param $at i32) (result i32)
    (if (${type}.lt_u ${apart} (${type}.const 3)) (then ${add(`(i32.add (local.get $at) (i32.shl ${wrapped} (i32.const 2)))`, '(i32.const 1)')}))
    (${op} (local.get $a) (local.get $b)))`;
};

const FREE = /^(local|global)\.|\.const$|^(block|loop|then|else|drop)$/;
const COMPARES = /^i(32|64)\.(eqz|eq|ne|[lg][te]_[su])$/;
const show = (node) => (isList(node) ? `(${node.map(show).join(' ')})` : String(node));

function instrument() {
  const tree = parse(expand(source)), module = tree[0];
  /** `near`: one of the three of a comparison, and not all of those are possible @type {{ name: string, ops: number, near: boolean }[]} */
  const probes = [], compares = new Set();
  let fn = '', here = -1; // the function and the counter that the code at hand belongs to
  const like = (node, ...items) => Object.assign(items, { line: node.line });
  const counter = (node, what, near) => probes.push({ name: `${fn}:${node.line} ${what} ${show(node).slice(0, 70)}`, ops: 0, near }) - 1;
  const probe = (node, what) => {
    here = counter(node, what, false);
    return parse(add(cell(PROBES + here), '(i32.const 1)'))[0];
  };
  const answers = (node, cond) => {
    const before = here, arms = [['then', probe(node, 'yes'), ['i32.const', '1']], ['else', probe(node, 'no'), ['i32.const', '0']]];
    here = before;
    return like(node, 'if', ['result', 'i32'], cond, ...arms);
  };
  const expression = (node, decided = false) => {
    if (!isList(node)) return node;
    const [op, ...args] = node, out = args.map((x) => expression(x));
    if (/^(block|loop|if|br.*|return)$/.test(op)) throw new Error(`line ${node.line}: ${op} inside an expression`);
    if (!FREE.test(op)) probes[here].ops++;
    if (op === 'select') return like(node, op, out[0], out[1], COMPARES.test(args[2][0]) ? out[2] : answers(node, out[2]));
    if (/^memory\./.test(op)) return like(node, 'call', op.replace('memory.', '$'), ...out);
    if (!COMPARES.test(op)) return like(node, op, ...out);
    let compared = like(node, op, ...out);
    if (out.length === 2) {
      compares.add(op);
      const [first] = ['one less', 'equal', 'one more'].map((what) => counter(node, what, true));
      compared = like(node, 'call', `$${op}`, ...out, ...parse(cell(PROBES + first)));
    }
    return decided ? compared : answers(node, compared);
  };
  const statements = (nodes) => nodes.flatMap((node, i) => {
    if (!isList(node)) return [node]; // a label
    const [op, ...args] = node, after = () => (i < nodes.length - 1 ? [probe(node, 'after')] : []);
    if (op === 'block') return [like(node, op, ...statements(args)), ...after()];
    if (op === 'loop') return [like(node, op, args[0], probe(node, 'round'), ...statements(args.slice(1))), ...after()];
    if (!/^(if|br.*|return)$/.test(op)) return [expression(node)];
    const last = op === 'if' ? 0 : args.length - 1, value = args[last] === undefined ? [] : [expression(args[last], op !== 'return')];
    probes[here].ops++;
    if (op === 'if') return [like(node, op, ...value, ['then', probe(args[0], 'then'), ...statements(args[1].slice(1))], ['else', probe(args[0], 'else'), ...statements(args[2]?.slice(1) ?? [])]), ...after()];
    if (op === 'br_if') return [like(node, 'if', ...value, ['then', probe(node, 'taken'), ['br', args[0]]]), probe(node, 'not taken')];
    if (op === 'br_table' && last === STATES) return [like(node, op, ...args.slice(0, last), ['call', '$state', ...value])];
    return [op === 'br' ? node : like(node, op, ...args.slice(0, last), ...value)];
  });
  for (const field of module) {
    if (field[0] !== 'func') continue;
    fn = field.find((x) => typeof x === 'string' && x[0] === '$') ?? String(field.find((x) => x[0] === 'export')[1]);
    const body = field.findLastIndex((x) => ['export', 'param', 'result', 'local'].includes(x[0])) + 1 || (isList(field[1]) ? 1 : 2);
    field.splice(body, Infinity, probe(like(field, 'func'), 'entry'), ...statements(field.slice(body)));
  }
  const memory = module.find((field) => field[0] === 'memory');
  memory.splice(-2, 2, String(c.PAGES + 1), String(c.PAGES + 1));
  module.push(...parse(HELPERS + [...compares].map(near).join('')));
  return { module: new WebAssembly.Module(assemble(tree)), probes };
}

/**
 * The most operations a step may take. The first number is for the tables of one block and for the end of a step,
 * where the careful path makes up to 296 bytes. See tests/work.test.js for streams that come near.
 */
export const mostWork = (budget) => 80000 + 80 * budget;

/** How often, coarsely: 1, 2, 3, 4-7, 8-15, 16-31, 32-127, or more. As in AFL, from 1 to 8; 0 for never. */
export const bucket = (n) => (n < 4 ? n : n < 8 ? 4 : n < 16 ? 5 : n < 32 ? 6 : n < 128 ? 7 : 8);

/** The module with counters, and what each one counts, as "function:line what code". The lines are those of src/inflate.wat. */
export const { module, probes } = instrument();

const costly = Uint32Array.from(probes.flatMap(({ ops }, i) => (ops ? [i, ops] : [])));

/** The counters of an instance of the module. */
export function counters(exports) {
  const page = new Uint32Array(exports.memory.buffer, PAGE), hits = page.subarray(PROBES, PROBES + probes.length);
  return {
    hits,
    /** how often each state followed each other: [from * 21 + to] */ pairs: page.subarray(PAIRS, PROBES),
    /** operations since `clear` */
    work() { let sum = page[1] >>> 4; for (let i = 0; i < costly.length; i += 2) sum += hits[costly[i]] * costly[i + 1]; return sum; },
    clear() { page.fill(0, 0, PROBES + probes.length); },
  };
}

/** An Inflater on it. */
export function probed() {
  const { exports } = new WebAssembly.Instance(module);
  return { inflater: new Inflater(exports), exports, ...counters(exports) };
}
