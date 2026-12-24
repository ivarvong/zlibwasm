// Every decision in src/inflate.wat, lib/ and tools/wat.js, each way, and which test takes it.
//   node tests/branches.js [--tests=steps,wat] [--md=FILE] [--csv=FILE] [--json=FILE] [--log=FILE,...]
// The test files run as they are, in processes that load this file first: it gives them the module of
// tests/probes.js for the one that ships, and the JavaScript with a counter at each decision, from
// tests/javascript.js. A condition with several parts has a line for each part, and `alone` says how often
// that part decided: the answer would have been another one if only it had said otherwise.
// --log is what tests/mutate.js wrote with --out: it tells what breaks if a decision goes wrong.
// Exits with 1 if a way is taken by no test and IMPOSSIBLE below does not say why.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { threadId } from 'node:worker_threads';
import { alone, bare, cases, instrument, numbered, decisions, slots } from './javascript.js';

const root = fileURLToPath(new URL('..', import.meta.url)), read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
export const JAVASCRIPT = ['lib/zlibwasm.js', 'lib/index.js', 'lib/workerd.js', 'tools/wat.js'];

/** Ways that cannot be taken: the file, "line's function: code: way", and the proof. */
export const IMPOSSIBLE = [
  [/(let i = 2; i < 10|for \(const part of blocks\)|let bit = ONE|of table\)|const \[kind, into\] of|let b = 0; b < size).*: loop no round/, 'it goes over a constant, or a list that is never empty, or a condition that holds at first'],
  [/let lane = 0; lane < m\[2\].*no round/, 'the shape has been checked: its number of lanes is one digit from 1 to 9 at least'],
  [/of expr\.matchAll.*no round/, 'the line above has made sure that there is a term'],
  [/(wake = \(\) => resolve).*await rejected/, 'nobody has a way to reject this promise'],
  [/ pull: while \(running\): loop no round/, 'a stream that is not running has been closed or has failed, and the platform pulls neither'],
  [/onTrailing\?\.\(rest\): optional nothing/, 'without onTrailing `written` is given nothing, and no write begins behind the end: before it the input has ended, or both sides have failed'],
];

// ---- in the process of a test file ------------------------------------------------------------

function countHere() {
  const dir = process.env.BRANCHES, { files, slots: size, cells, page } = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')), notes = [];
  process.env.BRANCHES_OF ??= path.basename(process.argv[1] ?? '', '.test.js');
  const counts = globalThis.$c = new Float64Array(size), frames = [], regexps = new Map();
  Object.assign(globalThis, {
    $answer(i, value) { counts[value ? i : i + 1]++; return value; },
    $begin() { frames.push(0); },
    $part(weight, value) { frames[frames.length - 1] += value ? 2 * weight : weight; return value; },
    $parts(i, value) { counts[i + frames.pop()]++; return value; },
    $thing(i, value) { counts[value === null || value === undefined ? i : i + 1]++; return value; },
    $promise(i, value) { if (typeof value?.then === 'function') value.then(() => { counts[i]++; }, () => { counts[i + 1]++; }); else counts[i]++; return value; },
    $least: (i, choose) => (a, b) => { const least = choose(a, b); counts[least === a ? i : i + 1]++; return least; },
    $regexp(place, regexp) { const mine = new Counted(regexp, regexp.flags); mine.place = `${place} ${regexp.source}`; if (!regexps.has(mine.place)) regexps.set(mine.place, cases(regexp.source).map(([name, source]) => ({ name, one: new RegExp(source, `${regexp.flags.replace(/[gy]/g, '')}y`), times: 0, before: 0 }))); return mine; },
  });
  class Counted extends RegExp {
    constructor(pattern, flags) { super(pattern, flags); this.place = pattern.place; }
    exec(text) { const m = super.exec(text); if (m) for (const c of regexps.get(this.place)) { c.one.lastIndex = m.index; if (c.one.exec(m.input)?.[0].length === m[0].length) c.times++; } return m; }
  }
  // the module: instances come and go, so only the last few are asked at once, and the rest at the end of each test
  const { Module, Instance } = WebAssembly, Ref = globalThis.WeakRef, shipped = fs.readFileSync(path.join(root, 'lib/inflate.wasm')), counted = fs.readFileSync(path.join(dir, 'counted.wasm')), known = new WeakSet(), sums = new Float64Array(cells);
  let alive = [];
  const ask = (some) => some.filter((ref) => { const memory = ref.deref(); if (!memory) return false; const hits = new Uint32Array(memory.buffer, page, cells); hits.forEach((n, i) => { sums[i] += n; }); hits.fill(0); return true; });
  WebAssembly.Module = class extends Module { constructor(bytes) { const ours = counted.length && bytes?.byteLength === shipped.length && shipped.equals(Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength)); super(ours ? counted : bytes); if (ours) known.add(this); } };
  WebAssembly.Instance = class extends Instance { constructor(of, ...more) { super(of, ...more); if (known.has(of)) { ask(alive.slice(-8)); alive.push(new Ref(this.exports.memory)); } } };
  module.registerHooks({ load(url, context, next) { const file = url.startsWith('file:') && path.relative(root, fileURLToPath(url)); return file && Object.hasOwn(files, file) ? { format: 'module', source: files[file], shortCircuit: true } : next(url, context); } });

  const note = (test) => {
    alive = ask(alive);
    const take = (list) => Array.from(list, (n, i) => [i, n]).filter(([, n]) => n);
    const done = { test, js: take(counts), wat: take(sums), regexps: [...regexps].flatMap(([place, all]) => all.map((c) => [place, c.name, c.times - c.before])) };
    counts.fill(0); sums.fill(0);
    for (const all of regexps.values()) for (const c of all) c.before = c.times;
    if (done.js.length || done.wat.length) notes.push(done);
  };
  if (process.env.NODE_TEST_CONTEXT && process.argv[1]?.endsWith('.test.js')) import('node:test').then(({ beforeEach, afterEach }) => { beforeEach(() => note('(before the tests)')); afterEach((context) => note(context.name)); });
  process.on('exit', () => { note('(in another process, or after the tests)'); fs.writeFileSync(path.join(dir, `${process.pid}-${threadId}.json`), JSON.stringify({ file: process.env.BRANCHES_OF, notes })); });
}
if (process.env.BRANCHES && !(process.execArgv.includes('--test') && !process.env.NODE_TEST_CONTEXT)) countHere();

// ---- the table ----------------------------------------------------------------------------------

const FILES = () => fs.readdirSync(path.join(root, 'tests')).filter((f) => f.endsWith('.test.js') && f !== 'branches.test.js').map((f) => f.replace('.test.js', ''));

/**
 * Runs these test files and returns { rows, failed }: a row for each way of each decision, as { file, id, where, code, kind, way, times,
 * tests, first, alone }, where `alone` is only there for the parts of a condition, and the names of the tests that failed.
 * Without `wat` the module is the one that ships; `skip` is a pattern for the names of tests to leave out.
 */
export async function measure(tests = FILES(), { wat: watToo = true, skip } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branches-'));
  try {
    const { probes, assembled, CELLS } = watToo ? await import('./probes.js') : { probes: [], assembled: '', CELLS: { page: 0, pairs: 0, first: 0, states: {} } };
    const files = {}, all = [];
    for (const file of JAVASCRIPT) { const text = read(file), first = all.length ? all.at(-1).slot + slots(all.at(-1)) : 0; files[file] = instrument(text, first, file); for (const d of numbered(decisions(text), first)) all.push({ ...d, file }); }
    const { page, states, pairs, first: firstProbe } = CELLS;
    fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ files, slots: all.at(-1).slot + slots(all.at(-1)), page, cells: firstProbe + probes.length }));
    fs.writeFileSync(path.join(dir, 'counted.wasm'), assembled);
    const { stdout } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...(skip ? [`--test-skip-pattern=${skip}`] : []), ...tests.map((name) => `tests/${name}.test.js`)], { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 28, env: { ...process.env, NODE_TEST_CONTEXT: undefined, BRANCHES: dir, NODE_OPTIONS: `--import=${import.meta.url}` } });
    const failed = [...stdout.matchAll(/^not ok \d+ - (.*)/gm)].map((m) => m[1]);
    const notes = fs.readdirSync(dir).filter((f) => /^\d/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).sort((a, b) => tests.indexOf(a.file) - tests.indexOf(b.file)).flatMap(({ file, notes }) => notes.map((n) => ({ ...n, file, js: new Map(n.js), wat: new Map(n.wat) })));
    if (!notes.length) throw new Error(`nothing was counted:\n${stdout.slice(-2000)}`);

    const rows = [], unseen = [], saying = (says) => says.map((v) => (v === undefined ? '-' : v ? 'yes' : 'no')).join(', ');
    /** `times(note)` is how often this way was taken in one test, and `alone(note)` how often this part decided by itself */
    const row = (about, times, decided) => {
      const sum = (of) => { let total = 0, first; const by = new Set(); for (const n of notes) { const k = of(n); if (k) { total += k; first ??= `${n.file}: ${n.test}`; by.add(n.file); } } return { total, first, by: [...by] }; };
      const { total, first, by } = sum(times), only = decided && sum(decided);
      rows.push({ ...about, code: about.code.slice(0, 200), times: total, first: (only ?? { first }).first, tests: by, alone: only?.total });
    };
    for (const d of all) {
      const { file, id, where, code, kind, ways, slot, parts, answer, matters, places } = d, at = (n, i) => n.js.get(slot + i) ?? 0;
      if (parts?.length > 1) {
        const combinations = Array.from({ length: 3 ** parts.length }, (_, i) => parts.map((_, p) => [undefined, false, true][Math.floor(i / 3 ** p) % 3])), tally = (n) => combinations.flatMap((says, i) => (at(n, i) ? [[says, at(n, i)]] : [])), text = read(file);
        for (const way of ways) row({ file, id, where, code, kind, way: kind === 'choice' ? `part ${way + 1}` : way }, (n) => tally(n).reduce((s, [says, k]) => s + (answer(says) === (kind === 'choice' ? way : way === 'yes') ? k : 0), 0));
        const possible = combinations.filter((says) => !says.includes(undefined)).map((full) => { const says = parts.map(() => undefined); answer(new Proxy(full, { get(_, i) { return i in full ? (says[i] = full[i]) : undefined; } })); return saying(says); });
        for (const says of new Set(possible)) if (!notes.some((n) => tally(n).some(([seen]) => saying(seen) === says))) unseen.push(`${file}:${id} ${code.slice(0, 200)}: ${says}`);
        parts.forEach((part, p) => { if (matters[p]) for (const way of ['yes', 'no']) row({ file, id: places[p], where, code: text.slice(bare(part).start, bare(part).end).replace(/\s+/g, ' '), kind: `part ${p + 1}`, way }, (n) => tally(n).reduce((s, [says, k]) => s + (says[p] === (way === 'yes') ? k : 0), 0), (n) => alone(answer, tally(n), p)[way]); });
      } else ways.forEach((way, i) => row({ file, id, where, code, kind, way }, i && (kind === 'default' || kind === 'try' || (kind === 'nullish' && d.node.type === 'assign')) ? (n) => at(n, 1) - at(n, 0) : (n) => at(n, i)));
    }
    const patterns = new Map(notes.flatMap((n) => n.regexps.map(([place, name]) => [`${place}\n${name}`, [place, name]])));
    for (const [place, name] of patterns.values()) { const [, file, line, source] = /^(.*?):(\d+) ([^]*)$/.exec(place); row({ file, id: line, where: '', code: `/${source}/`, kind: 'pattern', way: name }, (n) => n.regexps.reduce((s, [p, w, k]) => s + (p === place && w === name ? k : 0), 0)); }
    const wat = (n, i) => n.wat.get(firstProbe + i) ?? 0;
    probes.forEach(({ fn, at, what, code, near, says }, i) => {
      if (!near) row({ file: 'src/inflate.wat', id: at, where: fn, code, kind: PATHS.test(what) ? 'path' : 'condition', way: what }, (n) => wat(n, i));
      else if (says && !says.some(Boolean)) { // the first of its combinations
        const { answer } = probes[i], all = Array.from({ length: 2 ** says.length }, (_, k) => i + k), tally = (n) => all.flatMap((k) => (wat(n, k) ? [[probes[k].says, wat(n, k)]] : []));
        for (const k of all) if (!notes.some((n) => wat(n, k))) unseen.push(`src/inflate.wat:${at} ${code}: ${saying(probes[k].says)}`);
        says.forEach((_, p) => { for (const way of ['yes', 'no']) row({ file: 'src/inflate.wat', id: at, where: fn, code, kind: `part ${p + 1}`, way }, (n) => tally(n).reduce((s, [v, k]) => s + (v[p] === (way === 'yes') ? k : 0), 0), (n) => alone(answer, tally(n), p)[way]); });
      }
    });
    // which state follows which is not a decision of one place, but most of what step decides
    const names = Object.entries(states).sort((a, b) => a[1] - b[1]).map(([name]) => name);
    return { rows, unseen, failed, output: stdout, states: names, follows: names.map((_, from) => names.map((_, to) => notes.reduce((s, n) => s + (n.wat.get(pairs + from * names.length + to) ?? 0), 0))) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const PATHS = /^(entry|round|after|arm )/;
const describe = ({ file, where, code, kind, way }) => `${file} ${where}: ${code}: ${kind} ${way}`;
/** Why this way cannot be taken, if that is known. */
export const impossible = (row) => IMPOSSIBLE.find(([what]) => what.test(describe(row)))?.[1];
/** Nobody takes it, or a part of a condition never decides by itself. */
export const missing = (row) => !(row.alone ?? row.times);
export const wrong = (rows) => rows.flatMap((row) => (missing(row) && !impossible(row) ? [`${row.file}:${row.id} ${describe(row)}`] : !missing(row) && impossible(row) ? [`not impossible after all: ${describe(row)}`] : []));

const TARGET = { 'src/inflate.wat': 'wat', 'lib/zlibwasm.js': 'js', 'lib/index.js': 'entry', 'lib/workerd.js': 'workerd', 'tools/wat.js': 'asm' };
/** The change of tests/mutate.js that makes this way go wrong. */
const OTHERWISE = { yes: 'never', then: 'never', taken: 'never', no: 'always', else: 'always', 'not taken': 'always', called: '', used: 'no-default', nothing: 'left-only', something: 'right-only', first: 'second', second: 'first', throws: 'catch-nothing', rounds: 'no-round', 'no round': '', round: '' };

/** `rows` with what a log of tests/mutate.js says of each: `wrong` is what notices if this way is not taken when it should be. */
export function withLog(rows, log) {
  const verdicts = new Map(log.map((m) => [m.id, m])), brief = ({ verdict, by = '' }) => (verdict === 'survived' ? 'nothing' : verdict === 'excused' ? `nothing: ${by}` : by.replace(/^quick: Expected values to be strictly (deep-)?equal:\s*/, 'random streams: ').replace(/^quick: /, 'random streams: ').replace(/\+ actual - expected\s*/, '').replace(/\s+/g, ' ').slice(0, 90));
  return rows.map((row) => {
    const { file, id, kind, way, code } = row, at = `${TARGET[file]}:${id}:`, change = kind === 'pattern' ? undefined : /^arm/.test(way) ? log.find((m) => m.id.startsWith('wat:') && m.from === way.split(' ')[2] && m.source.includes('br_table'))?.id.slice(at.length) : OTHERWISE[way];
    // the first part of a condition starts where the condition does, and the condition itself comes first
    const one = change && [...(kind.startsWith('part') ? [`${change}~2`] : []), change].map((name) => verdicts.get(at + name)).find(Boolean);
    return { ...row, code, wrong: one ? brief(one) : '' };
  });
}

const COLUMNS = ['file', 'place', 'function', 'decision', 'kind', 'way', 'times', 'alone', 'first test', 'test files', 'if it goes wrong'];
const cells = (row) => [row.file, row.id, row.where, row.code, row.kind, row.way, row.times, row.alone ?? '', row.first ?? '', row.tests.join(' '), missing(row) ? `cannot be: ${impossible(row) ?? '?'}` : row.wrong ?? ''];
const csv = (rows) => [COLUMNS, ...rows.map(cells)].map((line) => line.map((cell) => (/[",\n]/.test(cell) ? `"${String(cell).replaceAll('"', '""')}"` : cell)).join()).join('\n') + '\n';
function markdown({ rows, unseen, failed, states, follows }) {
  const cell = (x) => String(x).replace(/\s+/g, ' ').replaceAll('|', '\\|'), out = [`# Every decision, each way\n\n${rows.length} ways, ${rows.filter((row) => !missing(row)).length} of them taken by the tests, and the others cannot be: see the last column. ` +
    `Written by \`node tests/branches.js\`. "alone" says how often a part of a condition decided by itself. These tests fail when the counters are in place, which use memory of their own: ${failed.join('; ') || 'none'}.\n`];
  for (const file of new Set(rows.map((row) => row.file))) {
    out.push(`\n## ${file}\n`);
    for (const where of new Set(rows.filter((row) => row.file === file).map((row) => row.where))) {
      out.push(`\n### ${where || 'top level'}\n\n| place | decision | | way | times | alone | first test | if it goes wrong |\n|---|---|---|---|--:|--:|---|---|\n`);
      let before;
      for (const row of rows.filter((r) => r.file === file && r.where === where)) { const [, id, , code, kind, way, times, only, first, , wrong] = cells(row), same = before === `${id} ${code}`; before = `${id} ${code}`; out.push(`| ${same ? '' : id} | ${same ? '' : `\`${cell(code).slice(0, 110).replaceAll('`', "'")}\``} | ${kind} | ${cell(way)} | ${times} | ${only} | ${cell(first)} | ${cell(wrong)} |\n`); }
    }
  }
  if (states.length) out.push(`\n## Which state of $step follows which\n\n| | ${states.map((s) => s.slice(3)).join(' | ')} |\n|---${'|--:'.repeat(states.length)}|\n${follows.map((line, i) => `| ${states[i].slice(3)} | ${line.map((n) => n || '').join(' | ')} |\n`).join('')}`);
  if (states.length) out.push(`\nWhat follows DONE, and what follows another state without being its successor, is the first state of the next stream.\n${traps()}`);
  out.push(`\n## Combinations of parts that no test has seen\n\nThese are no gaps by themselves: each part has decided alone, above. Some cannot be.\n\n${unseen.map((what) => `- \`${what.replaceAll('`', "'")}\`\n`).join('')}`);
  return out.join('');
}
/** The decisions that WebAssembly makes: whether an access is inside of the memory, and a divisor is not 0. */
function traps() {
  const count = {}, source = read('src/inflate.wat').replace(/;;.*/g, ''), of = (fn) => (count[fn] ??= { access: 0, divide: 0, other: 0 });
  let fn = '';
  for (const [, op, name] of source.matchAll(/\(([\w.]+)(?:\s+(?:\(export )?["$](\w+))?/g)) {
    if (op === 'func') fn = name;
    if (/\.(load|store)|^memory\.(copy|fill)/.test(op)) of(fn).access++; else if (/\.(div|rem)_/.test(op)) of(fn).divide++; else if (/^(unreachable|call_indirect|memory\.grow|table)|\.trunc_f/.test(op)) of(fn).other++;
  }
  return `\n## What could trap\n\nNo test has ever seen one of these trap, and none may: each is a decision that must always go one way. tests/bounds.js checks every access against the regions of its function, which is stricter than WebAssembly.\n\n| function | loads, stores, copies, fills | divisions | other |\n|---|--:|--:|--:|\n${Object.entries(count).map(([name, n]) => `| ${name} | ${n.access} | ${n.divide} | ${n.other} |\n`).join('')}` +
    '\nThe divisors are the constants 65521 and 31, and in `$init` a distance from 1 to 15. The memory has 3 pages, no more and no less, and nothing grows it.\n';
}

async function main() {
  const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3), started = process.uptime();
  const found = await measure(option('tests')?.split(',')), { failed } = found, bad = wrong(found.rows);
  if (option('log')) found.rows = withLog(found.rows, option('log').split(',').flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))));
  const { rows } = found, write = (name, text) => { if (option(name)) fs.writeFileSync(option(name), text()); };
  write('json', () => JSON.stringify(rows));
  write('csv', () => csv(rows));
  write('md', () => markdown(found));
  console.log(`${rows.length} ways in ${(process.uptime() - started).toFixed()} s, ${rows.filter(missing).length} not taken, of which ${bad.length} without a reason; tests that failed: ${failed.join('; ') || 'none'}`);
  bad.forEach((what) => console.log(what));
  process.exitCode = bad.length ? 1 : 0;
}
if (!process.env.BRANCHES && process.argv[1] === fileURLToPath(import.meta.url)) await main();
