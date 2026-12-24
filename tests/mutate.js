// Tests the tests: plants one small bug at a time and sees whether any test notices.
//   node tests/mutate.js [--target=wat,js,asm] [--line=N] [--sample=N --seed=1] [--jobs=2]
//                        [--out=FILE] [--again=FILE] [--tests=steps,format] [--id=ID [--show]] [--list]
// wat is src/inflate.wat, js is lib/zlibwasm.js, asm is tools/wat.js. --out appends one
// line of JSON per mutant and skips those that are in there already, so a run can go on
// later; --again runs only what survived in such a file, --tests only these test files;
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
import { random } from './streams.js';

const root = fileURLToPath(new URL('..', import.meta.url)), read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;

// The test files that can notice a mutant, quickest first. package.test.js would notice
// every change to the size of the module, by the number in the README, and some to the
// types where there is a TypeScript. That is no merit.
const SKIP = 'numbers in the README|types in lib/';
const TARGETS = {
  wat: { file: 'src/inflate.wat', mutants: watMutants, tests: ['steps', 'rounds', 'work', 'corpus', 'entries', 'buffers', 'format', 'package', 'tables', 'module', 'checksums', 'states', 'rfc', 'random'] },
  js: { file: 'lib/zlibwasm.js', mutants: jsMutants, tests: ['steps', 'errors', 'buffers', 'package', 'format', 'callers', 'lives', 'orders', 'streams', 'work', 'module'] },
  asm: { file: 'tools/wat.js', mutants: jsMutants, tests: ['wat', 'binary', 'package', 'tables', 'random'] },
};
const LIMIT = 45_000, QUICK_LIMIT = 30_000; // ms, far more than they take, also on a busy machine
const MOST = 2 ** 30; // bytes of memory; the tests stay below a third of it

// ---- what to change in the .wat --------------------------------------------------

/** [name of the change, start, end, new text] for one place in the source, with the function it is in */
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
  function* visit(node, where) {
    if (!node.items) return;
    const op = is(node), [first, a, b, c] = node.items, args = node.items.filter((x) => x.items);
    const change = (name, to, from = node) => [where, name, from.at, from.end, to];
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
    const condition = op === 'br_if' ? b : op === 'if' ? args.find((x) => is(x) !== 'result') : op === 'select' ? c : undefined;
    if (condition) { yield change('never', `(i32.and ${code(condition)} (i32.const 0))`, condition); yield change('always', `(i32.or ${code(condition)} (i32.const 1))`, condition); }
    if (op === 'br' || op === 'call' || /^(local|global)\.set$|store|^memory\.(copy|fill)$/.test(op)) yield change('removed', '(nop)');
    if (op === 'local.tee') yield change('not kept', code(b));
    for (const x of node.items) yield* visit(x, where);
  }
  yield* visit(top, '');
}
// Alignment is a hint that changes nothing but speed, so it is left alone.
const OTHER = Object.fromEntries(Object.entries({
  'i32.eq': 'ne', 'i32.ne': 'eq', 'i64.eq': 'ne', 'i64.ne': 'eq', 'i32.eqz': '', 'i64.eqz': '',
  'i32.lt_u': 'le_u lt_s ge_u', 'i32.le_u': 'lt_u le_s gt_u', 'i32.gt_u': 'ge_u gt_s le_u', 'i32.ge_u': 'gt_u ge_s lt_u', 'i32.lt_s': 'le_s lt_u ge_s', 'i32.le_s': 'lt_s le_u gt_s',
  'i64.lt_u': 'le_u lt_s ge_u', 'i32.add': 'sub', 'i32.sub': 'add', 'i64.add': 'sub', 'i64.sub': 'add', 'i32.mul': 'add', 'i32.rem_u': 'rem_s div_u',
  'i32.and': 'or', 'i64.and': 'or', 'i32.or': 'and xor add', 'i64.or': 'and xor add', 'i32.xor': 'or and', 'i64.xor': 'or and', 'v128.xor': 'or and', 'v128.and': 'or',
  'i32.shl': 'shr_u rotl', 'i32.shr_u': 'shl shr_s', 'i64.shl': 'shr_u rotl', 'i64.shr_u': 'shl shr_s', 'i32.rotl': 'rotr', 'i32.rotr': 'rotl',
  'i32.load8_u': 'load8_s load16_u', 'i32.load16_u': 'load16_s load8_u load', 'i32.store8': 'store16', 'i32.store16': 'store8 store', 'i64.load32_u': 'load load16_u', 'i64.load8_u': 'load16_u', 'i64.extend_i32_u': 'extend_i32_s',
}).map(([op, others]) => [op, others.split(' ').filter(Boolean).map((o) => `${op.slice(0, op.indexOf('.') + 1)}${o}`)]));

// ---- what to change in JavaScript ------------------------------------------------

// There is no parser at hand, so this goes by tokens. What does not parse in the end is "invalid".
const SWAPS = { '<': '<= >=', '<=': '< >', '>': '>= <=', '>=': '> <', '===': '!==', '!==': '===', '&&': '||', '||': '&&', '??': '|| &&', '+': '-', '-': '+', '*': '/', '/': '*', '%': '*', '**': '*', '&': '|', '|': '&', '^': '|', '<<': '>>', '>>': '<<', '>>>': '>>', '>>>=': '>>=',
  '>>=': '<<=', '+=': '-= =', '-=': '+= =', '^=': '|= =', '|=': '&= =', '??=': '=', '++': '--', '--': '++', '?.': '.', true: 'false', false: 'true', continue: 'break', break: 'continue', min: 'max', max: 'min', floor: 'ceil', some: 'every', Infinity: '0', slice: 'subarray', subarray: 'slice', yield: 'void', shift: 'pop', pop: 'shift' };

function* jsMutants(text) {
  const tokens = [];
  for (const m of text.matchAll(/\s+|\/\/.*|\/\*[^]*?\*\/|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e\d+)?)n?|#?[\w$]+|[<>=!*&|?]+=|>>>|=>|\.\.\.|\+\+|--|\*\*|&&|\|\||\?\?|\?\.|<<|>>|[+\-^%]=|\/(?![*\/])(?:[^\/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*|./g)) {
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
  const { file, mutants } = TARGETS[target], text = read(file), found = new Map(), starts = [0, ...Array.from(text.matchAll(/\n/g), (m) => m.index + 1)];
  const one = (s) => s.replace(/\s+/g, ' ').trim();
  for (const [where, change, at, end, to] of mutants(text)) {
    if (text.slice(at, end) === to || found.has(`${at} ${end} ${to}`)) continue;
    const line = starts.findLastIndex((start) => start <= at) + 1;
    found.set(`${at} ${end} ${to}`, { id: `${target}:${line}:${at - starts[line - 1] + 1}:${change.replaceAll(' ', '-')}`, target, line, where, from: one(text.slice(at, end)).slice(0, 160), to: one(to).slice(0, 160), source: one(text.slice(starts[line - 1], starts[line])), text: () => text.slice(0, at) + to + text.slice(end) });
  }
  return [...found.values()];
}

/** The files of a mutant, or why there are none: 'invalid' or 'same'. */
function files(target, text) {
  if (target !== 'wat') {
    try { new Function(text.replace(/^export (?=\w)/gm, '')); } catch { return 'invalid'; }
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

/** In a process of its own: the first streams of random.test.js, and some checksums. They take 3 million rounds of loops. */
async function killer() {
  const { Inflater } = await import('../lib/index.js'), { check } = await import('./check.js'), { randomCase } = await import('./streams.js');
  const noise = random(9).bytes(9000), slow = (data) => { let a = 1, b = 0; for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; } return b * 65536 + a; };
  const lengths = [0, 1, 7, 8, 9, 31, 32, 33, 599, 600, 601, 900, 2352, 2400, 5551, 5552, 5553, 8999], sums = lengths.map((n) => [n, zlib.crc32(noise.subarray(0, n)), slow(noise.subarray(0, n))]);
  process.on('message', (text) => {
    try {
      const { exports } = new WebAssembly.Instance(new WebAssembly.Module(fuelled(text, 2e7))), inflater = new Inflater(exports), r = random(2);
      inflater.push(noise);
      for (const [n, crc, adler] of sums) if (exports.crc32(0, inflater.unread.byteOffset, n) >>> 0 !== crc || exports.adler32(1, inflater.unread.byteOffset, n) >>> 0 !== adler) throw new Error('checksum');
      for (let i = 0; i < 100; i++) check(r, inflater, randomCase(r));
      process.send(null);
    } catch (error) { process.send(String(error.message).slice(0, 200)); }
  });
  process.send('ready');
}

/** Why nobody can notice this mutant, if that is known. */
const excuse = ({ target, where, id, from, source }) => EQUIVALENT[target].find(([places, change, text]) => places.test(where) && change.test(id.split(':')[3]) && text.test(`${from} in ${source}`))?.[3];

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
  async run(mutant, tests) {
    const { target } = mutant, changed = files(target, mutant.text());
    if (typeof changed === 'string') return { verdict: changed };
    const quick = target === 'wat' && !option('again') ? await this.quick(mutant.text()) : undefined;
    if (quick) return { verdict: 'killed', by: `quick: ${quick}` };
    const write = (all) => { for (const [file, content] of Object.entries(all)) fs.writeFileSync(path.join(this.dir, file), content); };
    write(changed);
    try {
      for (const name of tests ?? TARGETS[target].tests) { const failed = await this.test(name); if (failed) return { verdict: 'killed', by: `${name}: ${failed}` }; }
      const reason = excuse(mutant);
      return reason && !tests ? { verdict: 'excused', by: reason } : { verdict: 'survived' };
    } finally { if (!process.argv.includes('--show')) write(Object.fromEntries(Object.keys(changed).map((f) => [f, fs.readFileSync(path.join(root, f))]))); }
  }
}

async function main() {
  const lines = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const id = option('id'), line = option('line'), out = option('out'), again = option('again'), tests = option('tests')?.split(',').filter(Boolean);
  const targets = (id ? id.split(':')[0] : option('target', 'wat,js,asm')).split(','), done = new Set(lines(out).map((m) => m.id)), survived = again && new Set(lines(again).filter((m) => m.verdict === 'survived').map((m) => m.id));
  let todo = targets.flatMap(mutants).filter((m) => (!id || m.id === id) && (!line || m.line === Number(line)) && (!survived || survived.has(m.id)));
  if (option('sample')) todo = random(Number(option('seed', 1))).sample(todo, Number(option('sample'))); // in random order, so what is done of it is a sample too
  todo = todo.filter((m) => !done.has(m.id));
  const print = ({ id, where, from, to }) => console.log(`${id}  ${where}  ${from}  ->  ${to || '(nothing)'}`);
  if (process.argv.includes('--list')) return todo.forEach(print);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(1));
  const count = {}, total = todo.length;
  const sound = new Slot(); // what fails without a mutant would seem to notice every one
  for (const name of new Set(targets.flatMap((target) => tests ?? TARGETS[target].tests))) { const failed = await sound.test(name); if (failed) throw new Error(`${name}.test.js fails as it is: ${failed}`); }
  sound.close();
  await Promise.all(Array.from({ length: Math.min(Number(option('jobs', 2)), total) }, async () => {
    const slot = new Slot();
    for (let mutant; (mutant = todo.shift());) {
      const { text, ...about } = mutant, result = await slot.run(mutant, tests), c = count[mutant.target] ??= { killed: 0, survived: 0, excused: 0, invalid: 0, same: 0 };
      c[result.verdict]++;
      if (out) fs.appendFileSync(out, `${JSON.stringify({ ...about, ...result })}\n`);
      if (result.verdict === 'survived' || id) { print(mutant); if (id) console.log(result, process.argv.includes('--show') ? slot.dir : ''); }
    }
    slot.close();
  }));
  for (const [target, c] of Object.entries(count)) console.log(`${target}: ${JSON.stringify(c)}, ${(100 * c.killed / (c.killed + c.survived)).toFixed(1)} % noticed`);
}

await (process.argv.includes('--killer') ? killer() : main());
