// Tests the tests: plants one small bug at a time and sees whether any test notices.
//   node tests/mutate.js [--target=wat,js,entry,workerd,asm] [--decisions] [--line=N,N] [--function=fast,join] [--sample=N --seed=1] [--jobs=2]
//                        [--out=FILE] [--again=FILE] [--tests=steps,format] [--table=FILE] [--id=ID [--show]] [--list]
// wat is src/inflate.wat, js is lib/zlibwasm.js, entry is lib/index.js, workerd is lib/workerd.js, asm is tools/wat.js.
// --decisions leaves out what is not about a decision. --out appends one
// line of JSON per mutant and skips those that are in there already, so a run can go on
// later; --again runs only what survived in such a file, --tests only these test files;
// --table is what tests/branches.js wrote with --json: then a line of the JavaScript meets only the tests that get there;
// --id runs a single mutant, and --show leaves its files in place and says where.
//
// A mutant of the .wat meets the first streams of random.test.js in a process that stays,
// which kills most of them in milliseconds. What is left, and every mutant of the
// JavaScript, gets a copy of the repository and the test files that concern it, until one
// of them fails. Whatever runs for too long, or takes too much memory, is stopped: that
// counts as noticed. All of it takes hours; --sample is there for less.
//
// "invalid" is what does not even load, "same" what gives the same module, and neither
// says anything about the tests. A survivor is a test that is missing, code that does
// nothing, or a change that nobody can see. tests/equivalent.js describes those of the
// last two kinds, with the reason; what fits there and survives counts as "excused".
import { fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { assemble, expand, parse } from '../tools/wat.js';
import { EQUIVALENT } from './equivalent.js';
import { cases, decisions, parse as parseJavaScript } from './javascript.js';
import { random } from './streams.js';

const root = fileURLToPath(new URL('..', import.meta.url)), read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;

// The test files that can notice a mutant, quickest first. package.test.js would notice
// every change to the size of the module, by the number in the README, and some to the
// types where there is a TypeScript. And where a path is gone, corpus.test.js says so without asking what for,
// as rounds.test.js does where copies of the same code differ. That is no merit.
const SKIP = 'numbers in the README|types in lib/|are the same code|the corpus takes every path';
const TARGETS = {
  wat: { file: 'src/inflate.wat', mutants: watMutants, tests: ['steps', 'rounds', 'work', 'corpus', 'entries', 'buffers', 'format', 'checksums', 'states', 'rfc', 'module', 'tables', 'random'] },
  js: { file: 'lib/zlibwasm.js', mutants: jsMutants, tests: ['steps', 'errors', 'buffers', 'package', 'format', 'callers', 'lives', 'orders', 'streams', 'leftovers', 'random', 'work', 'module'] },
  entry: { file: 'lib/index.js', mutants: jsMutants, tests: ['streams', 'package', 'callers'] },
  workerd: { file: 'lib/workerd.js', mutants: jsMutants, tests: ['package'] },
  asm: { file: 'tools/wat.js', mutants: jsMutants, tests: ['wat', 'binary', 'package', 'tables', 'random'] },
};
const LIMIT = 45_000, QUICK_LIMIT = 30_000; // ms, far more than they take, also on a busy machine
const MOST = 2 ** 30; // bytes of memory; the tests stay below a third of it

// ---- what to change in the .wat --------------------------------------------------

/** [function, name of the change, start, end, new text, whether a decision may come out otherwise] for one place in the source */
function* watMutants(text) {
  // like parse() of tools/wat.js, but every node knows where it stands
  const top = { items: [] }, stack = [top];
  for (const { 0: all, index: at } of text.matchAll(/;;.*|[()]|"(?:[^"\\]|\\.)*"|[^\s()";]+/g)) {
    const parent = stack.at(-1), node = { at, end: at + all.length, text: all };
    if (all === ')') { stack.pop().end = node.end; continue; }
    if (all.startsWith(';;')) continue;
    parent.items.push(node);
    if (all === '(') stack.push(Object.assign(node, { items: [], text: undefined }));
  }
  const is = (list) => (list.items ? list.items[0]?.text : undefined), code = (node) => text.slice(node.at, node.end);
  function* visit(node, where, inside = false) {
    if (!node.items) return;
    const op = is(node), [first, a, b, c] = node.items, args = node.items.filter((x) => x.items);
    const condition = op === 'br_if' ? b : op === 'if' ? args.find((x) => is(x) !== 'result') : op === 'select' ? c : undefined;
    const compares = /^i(32|64)\.(eqz|eq|ne|[lg][te]_[su])$/.test(op), decides = inside || compares || /^(br|br_table|return)$/.test(op);
    const change = (name, to, from = node) => [where, name, from.at, from.end, to, decides || from === condition];
    if (op === 'func') where = a.items ? code(a.items[1]).slice(1, -1) : a.text.slice(1);
    if (op === '@const') for (const by of /^[A-Z]+_|^(DONE|NEED|MORE|ZLIB|GZIP|RAW)$/.test(a.text) ? ['+1'] : ['+1', '-1', '+16', '-16']) yield change(by, b.text + by, b);
    if (op === 'data') for (const { 0: byte, index } of b.text.matchAll(/\\[0-9a-f]{2}/g)) yield [where, 'byte', b.at + index, b.at + index + 3, `\\${(parseInt(byte.slice(1), 16) ^ 1).toString(16).padStart(2, '0')}`];
    if (/^i(32|64)\.const$/.test(op)) for (const by of [1n, -1n]) yield change(by > 0 ? '+1' : '-1', /[A-Z]{2}|^[A-Z]/.test(a.text.replace(/0x\w+/g, '')) ? a.text + (by > 0 ? '+1' : '-1') : String((a.text[0] === '-' ? -BigInt(a.text.slice(1)) : BigInt(a.text)) + by), a);
    if (op === 'v128.const') for (const lane of node.items.slice(2)) yield change('lane+1', String(Number(lane.text) + 1), lane);
    for (const x of node.items) if (/^offset=/.test(x.text)) for (const by of ['+1', '-1']) yield change(`offset${by}`, /[A-Z]/.test(x.text) ? x.text + by : `offset=${Number(x.text.slice(7)) + Number(by)}`, x);
    for (const other of OTHER[op] ?? []) yield change(other, other, first);
    const type = op?.slice(0, 3), sort = op?.slice(4);
    if (/^(add|sub|mul|and|or|xor|shl|shr_[su]|rotl|rotr|rem_u)$/.test(sort)) yield change('left only', code(a));
    if (/^(add|and|or|xor)$/.test(sort)) yield change('right only', code(b));
    if (/^(sub|shl|shr_[su]|rem_u)$/.test(sort)) yield change('swapped', `(${op} ${code(b)} ${code(a)})`);
    if (sort === 'eqz') yield change('not eqz', `(${type}.ne ${code(a)} (${type}.const 0))`);
    const answer = condition ?? (compares && !inside ? node : undefined); // a comparison may also serve as a number
    if (answer) for (const [name, to] of [['never', `(i32.and ${code(answer)} (i32.const 0))`], ['always', `(i32.or ${code(answer)} (i32.const 1))`], ['inverted', `(i32.eqz ${code(answer)})`]]) yield change(name, to, answer);
    if (op === 'br_table') { const arms = node.items.filter((x) => x.text?.[0] === '$'); for (const [i, arm] of arms.entries()) { const other = (x) => x.text !== arm.text; for (const to of [arms.slice(0, i).findLast(other), arms.slice(i).find(other)]) if (to) yield change(to.text, to.text, arm); } }
    if (op === 'return' || op === 'br' || op === 'call' || /^(local|global)\.set$|store|^memory\.(copy|fill)$/.test(op)) yield change('removed', '(nop)');
    if (op === 'local.tee') yield change('not kept', code(b));
    for (const x of node.items) yield* visit(x, where, x === condition || op !== 'call' && (inside || compares));
  }
  yield* visit(top, '');
}
// Alignment is a hint that changes nothing but speed, so it is left alone.
const OTHER = Object.fromEntries(Object.entries({
  'i32.eq': 'ne le_u ge_u', 'i32.ne': 'eq lt_u gt_u', 'i64.eq': 'ne', 'i64.ne': 'eq', 'i32.eqz': '', 'i64.eqz': '',
  'i32.lt_u': 'le_u lt_s ge_u', 'i32.le_u': 'lt_u le_s gt_u', 'i32.gt_u': 'ge_u gt_s le_u', 'i32.ge_u': 'gt_u ge_s lt_u', 'i32.lt_s': 'le_s lt_u ge_s', 'i32.le_s': 'lt_s le_u gt_s',
  'i64.lt_u': 'le_u lt_s ge_u', 'i32.add': 'sub', 'i32.sub': 'add', 'i64.add': 'sub', 'i64.sub': 'add', 'i32.mul': 'add', 'i32.rem_u': 'rem_s div_u',
  'i32.and': 'or', 'i64.and': 'or', 'i32.or': 'and xor add', 'i64.or': 'and xor add', 'i32.xor': 'or and', 'i64.xor': 'or and', 'v128.xor': 'or and', 'v128.and': 'or',
  'i32.shl': 'shr_u rotl', 'i32.shr_u': 'shl shr_s', 'i64.shl': 'shr_u rotl', 'i64.shr_u': 'shl shr_s', 'i32.rotl': 'rotr', 'i32.rotr': 'rotl',
  'i32.load8_u': 'load8_s load16_u', 'i32.load16_u': 'load16_s load8_u load', 'i32.store8': 'store16', 'i32.store16': 'store8 store', 'i64.load32_u': 'load load16_u', 'i64.load8_u': 'load16_u', 'i64.extend_i32_u': 'extend_i32_s',
}).map(([op, others]) => [op, others.split(' ').filter(Boolean).map((o) => `${op.slice(0, op.indexOf('.') + 1)}${o}`)]));

// ---- what to change in JavaScript ------------------------------------------------

// By tokens, whatever they are for; what does not parse in the end is "invalid". And the decisions, each of them turned round.
const SWAPS = { '<': '<= >=', '<=': '< >', '>': '>= <=', '>=': '> <', '===': '!==', '!==': '===', '&&': '||', '||': '&&', '??': '|| &&', '+': '-', '-': '+', '*': '/', '/': '*', '%': '*', '**': '*', '&': '|', '|': '&', '^': '|', '<<': '>>', '>>': '<<', '>>>': '>>', '>>>=': '>>=',
  '>>=': '<<=', '+=': '-= =', '-=': '+= =', '^=': '|= =', '|=': '&= =', '??=': '=', '++': '--', '--': '++', '?.': '.', true: 'false', false: 'true', continue: 'break', break: 'continue', min: 'max', max: 'min', floor: 'ceil', some: 'every', Infinity: '0', slice: 'subarray', subarray: 'slice', yield: 'void', shift: 'pop', pop: 'shift' };

function* jsMutants(text) {
  const all = decisions(text), conditions = all.filter(({ parts }) => parts).map(({ node }) => node);
  // both kinds say in which function or class they are, and mean the last one that begins ahead of them
  const places = [...text.matchAll(/^ *(?:export )?(?:async )?(?:function|class) (\w+)/gm)], place = (at) => places.findLast(({ index }) => index <= at)?.[1] ?? '';
  for (const [, name, at, ...more] of decisive(text, all)) yield [place(at), name, at, ...more];
  for (const mutant of byToken(text)) yield [...mutant, conditions.some(({ start, end }) => start <= mutant[2] && mutant[3] <= end) || ['no await', '.', '||', '&&', '=', 'min', 'max', 'break', 'continue'].includes(mutant[1])];
}

/** What tests/branches.js has a line for, going wrong. */
function* decisive(text, all) {
  const code = (n) => text.slice(n.start, n.end), empty = '{ /* nothing */ }';
  for (const { kind, node, parts } of all) {
    const change = (name, to, { start, end } = node) => ['', name, start, end, to, true];
    if (parts) for (const part of parts.length > 1 ? [node, ...parts] : [node]) for (const [name, to] of [['always', `(${code(part)}, true)`], ['never', `(${code(part)}, false)`], ['inverted', `!(${code(part)})`]]) yield change(name, to, part);
    if (kind === 'loop') { yield change('no round', ';'); yield change('one round', `{ ${code(node.body)} break; }`, node.body); }
    if (kind === 'default') yield change('no default', code(node.left));
    if (kind === 'nullish' && node.type === 'logical') { yield change('left only', code(node.left)); yield change('right only', `(${code(node.right)})`); }
    if (kind === 'least') { yield change('first', `(${code(node.args[0])})`); yield change('second', `(${code(node.args[1])})`); }
    if (kind === 'try' && node.handler) { if (node.handler.kids.length) yield change('catch nothing', empty, node.handler); yield change('no catch', `{ throw ${text.slice(node.body.end, node.handler.start).match(/\w+(?=\))/)?.[0] ?? 'new Error()'}; }`, node.handler); }
    if (kind === 'try' && node.after) { yield change('no finally', empty, node.after); yield change('only finally', empty, node.body); }
  }
  const visit = function* (node) {
    if (/^(return|throw|break|continue)$/.test(node.type)) yield ['', 'removed', node.start, node.end - (text[node.end - 1] === ';' ? 1 : 0), '', true];
    if (node.type === 'regexp') { const [, source, flags] = /^\/(.*)\/(\w*)$/s.exec(code(node)); for (const [what, one] of cases(source)) yield ['', what, node.start, node.end, `/${one || '(?:)'}/${flags}`, true]; }
    for (const kid of node.kids) yield* visit(kid);
  };
  yield* visit(parseJavaScript(text));
}

function* byToken(text) {
  const tokens = [];
  for (const m of text.matchAll(/\s+|\/\/.*|\/\*[^]*?\*\/|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e\d+)?)n?|#?[\w$]+|[<>=!*&|?]+=|>>>|=>|\.\.\.|\+\+|--|\*\*|&&|\|\||\?\?|\?\.|<<|>>|[+\-^%]=|\/(?![*\/])(?:[^\/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*(?![*\/])|./g)) {
    let all = m[0];
    if (/^(\s|\/\/|\/\*)/.test(all)) continue;
    const before = tokens.at(-1)?.text ?? ';', value = /^([\w$'"`\])]|#\w)/.test(before) && !/^(return|typeof|case|of|in|await|yield|throw|new|else)$/.test(before);
    if (all[0] === '/' && all.length > 1 && value) throw new Error(`cannot tell whether this is a regular expression: ${all}`);
    tokens.push({ at: m.index, end: m.index + all.length, text: all, unary: !value });
  }
  const close = (i) => { for (let depth = 0; i < tokens.length; i++) { if (/^[([{]$/.test(tokens[i].text)) depth++; else if (/^[)\]}]$/.test(tokens[i].text) && --depth <= 0) return i; } return i; };
  let where = '';
  for (let i = 0; i < tokens.length; i++) {
    const { at, end, text: t, unary } = tokens[i], next = tokens[i + 1]?.text, before = tokens[i - 1]?.text ?? ';';
    const change = (name, to, from = at, until = end) => [where, name, from, until, to];
    if (/^(function|class)$/.test(t) && /^\w/.test(next)) where = next;
    if (/^\d/.test(t)) for (const by of [1, -1]) yield change(by > 0 ? '+1' : '-1', t.endsWith('n') ? `(${t}${by > 0 ? '+' : '-'}1n)` : `(${t}${by > 0 ? '+' : '-'}1)`);
    else if (/^['"`]/.test(t)) yield change('text', t.length > 2 ? `${t[0]}${t[0]}` : `'?'`);
    else if (t === '-' && unary) yield change('no minus', '');
    else if (t === '!') yield change('no !', '');
    else if (t === 'await') yield change('no await', '');
    else if (Object.hasOwn(SWAPS, t) && !(t === '*' && before === 'function')) for (const other of SWAPS[t].split(' ')) yield change(other, other);
    if (/^(if|while)$/.test(t) && next === '(') { const last = close(i + 1); for (const to of ['true', 'false']) yield change(to, `(${to})`, tokens[i + 1].at, tokens[last].end); }
    if (/^[;{})]$|^else$/.test(before) && /^[\w$]/.test(t) && !/^(const|let|if|for|while|try|catch|finally|do|else|function|class|export|import|async|static|get|set|constructor|case|default)$/.test(t)) {
      let j = i;
      for (; j < tokens.length && !/^[;})\]]$/.test(tokens[j].text); j++) if (/^[([{]$/.test(tokens[j].text)) j = close(j);
      if (tokens[j]?.text === ';' && j > i + 1) yield change('removed', '', at, tokens[j].at);
    }
  }
}

// ---- running them ---------------------------------------------------------------

/** All mutants of a target, in the order of the source. An id is target:line:column:change. */
function mutants(target) {
  const { file, mutants } = TARGETS[target], text = read(file), found = new Map(), names = new Map(), starts = [0, ...Array.from(text.matchAll(/\n/g), (m) => m.index + 1)];
  const one = (s) => s.replace(/\s+/g, ' ').trim();
  for (const [where, change, at, end, to, decides] of mutants(text)) {
    if (text.slice(at, end) === to || found.has(`${at} ${end} ${to}`)) continue;
    const line = starts.findLastIndex((start) => start <= at) + 1, name = `${target}:${line}:${at - starts[line - 1] + 1}:${change.replaceAll(/\s+/g, '-')}`, before = names.get(name) ?? 0;
    names.set(name, before + 1); // a condition and its first part start at the same place
    found.set(`${at} ${end} ${to}`, { id: before ? `${name}~${before + 1}` : name, target, line, where, decides: Boolean(decides), from: one(text.slice(at, end)).slice(0, 160), to: one(to).slice(0, 160), source: one(text.slice(starts[line - 1], starts[line])), nth: text.slice(starts[line - 1], at).split(text.slice(at, end)).length, before: one(text.slice(starts[Math.max(0, line - 4)], starts[line - 1])), text: () => text.slice(0, at) + to + text.slice(end) });
  }
  return [...found.values()];
}

/** The files of a mutant, or why there are none: 'invalid' or 'same'. */
function files(target, text) {
  if (target !== 'wat') {
    try { new Function(text.replace(/^import .*|^export \{.*|^export (?=\w)/gm, '')); } catch { return 'invalid'; }
    return { [TARGETS[target].file]: text };
  }
  let wasm;
  try { wasm = Buffer.from(assemble(parse(expand(text)))); } catch { return 'invalid'; }
  if (wasm.equals(shipped)) return 'same';
  if (!WebAssembly.validate(wasm)) return 'invalid';
  return { 'src/inflate.wat': text, 'lib/inflate.wasm': wasm, 'lib/inflate-bytes.js': read('lib/inflate-bytes.js').replace(/'[^']*'/, `'${wasm.toString('base64')}'`) };
}
const shipped = fs.readFileSync(path.join(root, 'lib/inflate.wasm'));

/** The module with a counter in every loop, so that one that goes on for ever ends in a trap. */
function fuelled(text, fuel) {
  const tree = parse(expand(text)), count = parse('(global.set $fuel (i32.sub (global.get $fuel) (i32.const 1))) (if (i32.eqz (global.get $fuel)) (then (unreachable)))');
  const visit = (node) => { if (!Array.isArray(node)) return; node.forEach(visit); if (node[0] === 'loop') node.splice(Array.isArray(node[1]) ? 1 : 2, 0, ...count); };
  visit(tree);
  tree[0].push(...parse(`(global $fuel (mut i32) (i32.const ${fuel}))`));
  return assemble(tree);
}

/** In a process of its own: the first streams of random.test.js, the corpus, and some checksums. They take some 40 million rounds of loops. */
async function killer() {
  const { Inflater } = await import('../lib/index.js'), { check } = await import('./check.js'), { judge, read: inputs } = await import('./evolve.js'), corpus = inputs(read('tests/corpus.txt')), { randomCase } = await import('./streams.js');
  const noise = random(9).bytes(9000), slow = (data) => { let a = 1, b = 0; for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; } return b * 65536 + a; };
  const lengths = [0, 1, 7, 8, 9, 31, 32, 33, 63, 64, 65, 599, 600, 601, 900, 2352, 2400, 5503, 5504, 5505, 5568, 8999], sums = lengths.map((n) => [n, zlib.crc32(noise.subarray(0, n)), slow(noise.subarray(0, n))]);
  process.on('message', (text) => {
    try {
      const { exports } = new WebAssembly.Instance(new WebAssembly.Module(fuelled(text, 2e8))), inflater = new Inflater(exports), r = random(2);
      inflater.push(noise);
      for (const [n, crc, adler] of sums) if (exports.crc32(0, inflater.unread.byteOffset, n) >>> 0 !== crc || exports.adler32(1, inflater.unread.byteOffset, n) >>> 0 !== adler) throw new Error('checksum');
      for (let i = 0; i < 100; i++) check(r, inflater, randomCase(r));
      for (const input of corpus) judge(input, inflater, inflater, random(1));
      inflater.reset();
      inflater.push(noise);
      if ([exports.commit(65537 - 9000), exports.skip(9001), exports.start(3, 0, 0, 0), inflater.unread.length, exports.commit(0), exports.skip(1), inflater.push(new Uint8Array(65536)), inflater.unread.length].join() !== '-60,-60,-60,9000,0,0,56537,65536') throw new Error('a call that cannot be, or its edge');
      process.send(null);
    } catch (error) { process.send(String(error.message).slice(0, 200)); }
  });
  process.send('ready');
}

/** Why nobody can notice this mutant, if that is known. */
const excuse = ({ target, where, id, from, source, before, nth }) => EQUIVALENT[target]?.find(([places, change, text]) => places.test(where) && change.test(id.split(':')[3].replace(/~\d+$/, '')) && text.test(`${from} in ${source}${text.source.includes(' after ') ? ` after ${before}` : ''}${text.source.includes(' #') ? ` #${nth}` : ''}`))?.[3];

class Slot {
  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutate-'));
    process.once('exit', () => this.close());
    for (const name of ['src', 'lib', 'tools', 'tests', 'bench', 'docs', '.github', 'build.js', 'package.json', 'README.md']) fs.cpSync(path.join(root, name), path.join(this.dir, name), { recursive: true });
  }
  close() { this.child?.kill('SIGKILL'); this.child = undefined; this.stop?.(); if (!process.argv.includes('--show')) fs.rmSync(this.dir, { recursive: true, force: true }); }

  /** What the quick streams say: undefined if they notice nothing. */
  async quick(text) {
    const answer = (ms) => new Promise((resolve) => {
      const { child } = this, timer = setTimeout(() => settle('timeout'), ms), settle = (what) => { clearTimeout(timer); child.removeAllListeners(); if (what === 'timeout' || what === 'crash') { child.kill('SIGKILL'); this.child = undefined; } resolve(what); };
      child.once('message', settle).once('exit', () => settle('crash'));
    });
    if (!this.child) { this.child = fork(fileURLToPath(import.meta.url), ['--killer'], { serialization: 'advanced' }); await answer(60_000); }
    const verdict = answer(QUICK_LIMIT);
    this.child.send(text);
    return (await verdict) ?? undefined;
  }

  /** Run one test file: undefined if it passes, or else the name of the first test that fails. */
  test(name) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--test-reporter=tap', `--test-skip-pattern=${SKIP}`, `tests/${name}.test.js`], { cwd: this.dir, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const kill = this.stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it is gone */ } }; // with whatever it has started
      let out = '', verdict;
      const timer = setTimeout(() => { verdict = 'timeout'; kill(); }, LIMIT);
      const watch = setInterval(() => { try { if (Number(fs.readFileSync(`/proc/${child.pid}/statm`, 'utf8').split(' ')[1]) * 4096 > MOST) { verdict ??= 'memory'; kill(); } } catch { /* it is gone, or this is not Linux */ } }, 200);
      child.stdout.setEncoding('utf8').on('data', (s) => { out += s; const m = /^ *not ok \d+ - (.*)$/m.exec(out); if (m && !verdict) { verdict = m[1]; kill(); } });
      child.on('close', (code) => { clearTimeout(timer); clearInterval(watch); resolve(verdict ?? (code ? 'crash' : undefined)); });
    });
  }

  /** @returns {Promise<{ verdict: string, by?: string }>} */
  async run(mutant, tests, there) {
    const { target, line } = mutant, changed = files(target, mutant.text());
    if (typeof changed === 'string') return { verdict: changed };
    if (target === 'wat' && !option('again') && !mutant.late) {
      const quick = await this.quick(mutant.text());
      return quick ? { verdict: 'killed', by: `quick: ${quick}` } : { verdict: 'later' };
    }
    const write = (all) => { for (const [file, content] of Object.entries(all)) fs.writeFileSync(path.join(this.dir, file), content); };
    write(changed);
    try {
      for (const name of tests ?? TARGETS[target].tests.filter((name) => there(target, line)?.has(name) ?? true)) { const failed = await this.test(name); if (failed) return { verdict: 'killed', by: `${name}: ${failed}` }; }
      const reason = excuse(mutant);
      return reason && !tests ? { verdict: 'excused', by: reason } : { verdict: 'survived' };
    } finally { if (!process.argv.includes('--show')) write(Object.fromEntries(Object.keys(changed).map((f) => [f, fs.readFileSync(path.join(root, f))]))); }
  }
}

async function main() {
  const lines = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const id = option('id'), line = option('line'), functions = option('function')?.split(','), out = option('out'), again = option('again'), tests = option('tests')?.split(',').filter(Boolean), decisions = process.argv.includes('--decisions');
  const targets = (id ? id.split(':')[0] : option('target', 'wat,js,entry,workerd,asm')).split(','), done = new Set(lines(out).map((m) => m.id)), survived = again && new Set(lines(again).filter((m) => m.verdict === 'survived').map((m) => m.id));
  /** the test files that get to this line of the JavaScript, if it has a decision that says so */
  const lineage = new Map();
  for (const { file, id, tests: by } of option('table') ? JSON.parse(fs.readFileSync(option('table'), 'utf8')) : []) { const key = `${file}:${id.split(':')[0]}`; lineage.set(key, new Set([...lineage.get(key) ?? [], ...by])); }
  const there = (target, line) => (target === 'wat' ? undefined : lineage.get(`${TARGETS[target].file}:${line}`));
  let todo = targets.flatMap(mutants).filter((m) => (!id || m.id === id) && (!line || line.split(',').includes(String(m.line))) && (!functions || functions.includes(m.where)) && (!decisions || m.decides) && (!survived || survived.has(m.id)));
  if (option('sample')) todo = random(Number(option('seed', 1))).sample(todo, Number(option('sample'))); // in random order, so what is done of it is a sample too
  todo = todo.filter((m) => !done.has(m.id));
  const print = ({ id, where, from, to }) => console.log(`${id}  ${where}  ${from}  ->  ${to || '(nothing)'}`);
  if (process.argv.includes('--list')) return todo.forEach(print);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(1));
  const count = {}, total = todo.length, wide = new Map();
  const sound = new Slot(); // what fails without a mutant would seem to notice every one
  for (const name of new Set(targets.flatMap((target) => tests ?? TARGETS[target].tests))) { const failed = await sound.test(name); if (failed) throw new Error(`${name}.test.js fails as it is: ${failed}`); }
  const quick = targets.includes('wat') && await sound.quick(read(TARGETS.wat.file));
  if (quick) throw new Error(`the quick streams fail as it is: ${quick}`);
  sound.close();
  await Promise.all(Array.from({ length: Math.min(Number(option('jobs', 2)), total) }, async () => {
    const slot = new Slot();
    for (let mutant; (mutant = todo.shift());) {
      const { text, late, ...about } = mutant, result = await slot.run(mutant, tests, there);
      if (result.verdict === 'later') { todo.push({ ...mutant, late: true }); continue; } // first those that take no time
      const c = count[mutant.target] ??= { killed: 0, survived: 0, excused: 0, invalid: 0, same: 0 };
      c[result.verdict]++;
      if (result.verdict === 'killed' && excuse(mutant)) wide.set(excuse(mutant), mutant.id);
      if (out) fs.appendFileSync(out, `${JSON.stringify({ ...about, ...result })}\n`);
      if (result.verdict === 'survived' || id) { print(mutant); if (id) console.log(result, process.argv.includes('--show') ? slot.dir : ''); }
    }
    slot.close();
  }));
  for (const [reason, id] of wide) console.log(`tests/equivalent.js excuses ${id} as well, which was noticed: ${reason}`);
  for (const [target, c] of Object.entries(count)) console.log(`${target}: ${JSON.stringify(c)}, ${(100 * c.killed / (c.killed + c.survived)).toFixed(1)} % noticed`);
}

export { mutants };
if (process.argv[1] === fileURLToPath(import.meta.url)) await (process.argv.includes('--killer') ? killer() : main());
