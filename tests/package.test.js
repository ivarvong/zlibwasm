// The package as a whole: what ships is what the source says, and what the
// README says is so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import * as zlibwasm from 'zlibwasm';
import { constants } from '../tools/wat.js';

const root = new URL('../', import.meta.url), read = (path) => fs.readFileSync(new URL(path, root), 'utf8');
const node = (...args) => execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const wasm = fs.readFileSync(new URL('lib/inflate.wasm', root)), module = new WebAssembly.Module(wasm);

test('lib/inflate.wasm is what src/inflate.wat assembles to', () => { node('build.js', '--check'); });

test('the build refuses what it does not understand, and then writes nothing', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zlibwasm-build-')), source = path.join(folder, 'src/inflate.wat'), wat = fs.readFileSync(new URL('src/inflate.wat', root), 'latin1');
  const build = (...args) => spawnSync(process.execPath, [path.join(folder, 'build.js'), ...args], { encoding: 'utf8' });
  try {
    for (const name of ['package.json', 'build.js', 'src', 'lib', 'tools']) fs.cpSync(new URL(name, root), path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, 'lib/inflate.wasm'), 'old');
    for (const args of [['--chek'], ['check'], ['--check', '--wat'], ['--check=1']]) assert.match(build(...args).stderr, /^usage: /, args.join(' '));
    const table = '(data (i32.const ORDER) "';
    assert(wat.includes(table));
    // a byte that is not UTF-8, and data behind the end of the memory
    for (const [other, message] of /** @type {const} */ ([[`${table}\xe9`, /not valid|Invalid/], [table.replace('ORDER', 'WLIMIT'), /RuntimeError/]])) {
      fs.writeFileSync(source, wat.replace(table, other), 'latin1');
      const { status, stderr } = build();
      assert.notEqual(status, 0, other);
      assert.match(stderr, message);
    }
    assert.equal(fs.readFileSync(path.join(folder, 'lib/inflate.wasm'), 'utf8'), 'old');
  } finally { fs.rmSync(folder, { recursive: true }); }
});

test('the module imports nothing and has 192 KiB of memory, which it only grows when it is told to, by 8 MiB at most', () => {
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const { memory, grow } = new WebAssembly.Instance(module).exports, c = constants(read('src/inflate.wat'));
  assert.equal(memory.buffer.byteLength, 192 * 1024);
  assert.equal(c.WLIMIT, memory.buffer.byteLength); // output to the last byte
  assert.equal(read('src/inflate.wat').match(/memory\.grow/g)?.length, 1);
  assert.deepEqual([grow(129), grow(128), memory.buffer.byteLength, grow(1)], [0, 1, (192 + 8192) * 1024, 0]);
});

test('there are no dependencies', () => {
  const manifest = JSON.parse(read('package.json'));
  for (const kind of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(manifest[kind], undefined);
  for (const dir of ['lib', 'tools', 'tests', 'bench', 'bench/race']) for (const file of fs.readdirSync(new URL(dir, root))) {
    if (!file.endsWith('.js')) continue;
    for (const [, from] of read(`${dir}/${file}`).matchAll(/^(?:import|export)\b[^;]*?from '([^']+)';$/gm)) assert.match(from, /^(node:|\.|zlibwasm$)/, `${dir}/${file}`);
  }
});

test('the repository holds no links, such as one to a folder of its author', () => {
  const links = fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map(({ parentPath, name }) => path.join(parentPath, name));
  assert.deepEqual(links.filter((link) => !/[\\/](node_modules|\.git)[\\/]/.test(link)), []);
});

test('CI runs actions by commit, because a tag can be moved to other code', () => {
  const uses = [...read('.github/workflows/ci.yml').matchAll(/\buses: *(.*)$/gm)].map(([, action]) => action);
  assert(uses.length > 0);
  for (const action of uses) assert.match(action, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
});

test('the declarations name exactly what there is', () => {
  const types = read('lib/index.d.ts'), names = [...types.matchAll(/^export (?:class|function) (\w+)/gm)].map(([, name]) => name);
  assert.deepEqual([...new Set(names)].sort(), Object.keys(zlibwasm).sort());
  const members = [...types.slice(types.indexOf('export class Inflater ')).split('\n}\n')[0].matchAll(/^  (?:readonly )?(\w+)[(:?]/gm)].map(([, name]) => name);
  const { Inflater } = zlibwasm, actual = [...Object.getOwnPropertyNames(Inflater.prototype), ...Object.keys(new Inflater())];
  assert.deepEqual(members.sort(), actual.sort());
});

const [, major, minor] = /^Version (\d+)\.(\d+)/.exec(spawnSync('tsc', ['--version'], { encoding: 'utf8' }).stdout ?? '') ?? [], tsc = Number(major) > 5 || (major === '5' && Number(minor) >= 7);
test('the types in lib/ are right, where there is a TypeScript to ask', { skip: !tsc && 'no tsc of version 5.7 or later' }, () => {
  const { status, stdout } = spawnSync('tsc', ['-p', 'jsconfig.json'], { cwd: root, encoding: 'utf8' });
  assert.equal(status, 0, stdout);
});

/** Runs this in a process that stands in for workerd: .wasm imports are modules, and code generation is off. */
const inWorker = (/** @type {string} */ script, before = '') => node('--conditions=workerd', '--input-type=module', '--eval', `
    import { registerHooks } from 'node:module';
    import fs from 'node:fs';
    globalThis.compiled = new WebAssembly.Module(fs.readFileSync('lib/inflate.wasm'));
    WebAssembly.Module = class { constructor() { throw new WebAssembly.CompileError('Wasm code generation disallowed by embedder'); } };
    registerHooks({ load: (url, context, next) => url.endsWith('.wasm') ? { format: 'module', shortCircuit: true, source: 'export default globalThis.compiled' } : next(url, context) });
    ${before}
    const { crc32, inflateStream } = await import('zlibwasm');
    ${script}`);

test('the entry for Workers takes the module from an import, and compiles nothing', { skip: 'Bun' in globalThis && 'needs module hooks' }, () => {
  assert.equal(inWorker("console.log(import.meta.resolve('zlibwasm').split('/').pop(), crc32(Buffer.from('123456789')).toString(16));"), 'workerd.js cbf43926\n');
});

test('and its streams give the event loop a turn without a timer, where there is another way', { skip: 'Bun' in globalThis && 'needs module hooks' }, () => {
  const script = `
    import zlib from 'node:zlib';
    const data = zlib.deflateSync(Buffer.alloc(2 ** 24)), length = async () => (await new Response(new Blob([data]).stream().pipeThrough(inflateStream('zlib'))).arrayBuffer()).byteLength;
    console.log(await length() === 2 ** 24, timers, waits.join('') === '0'.repeat(waits.length), waits.length);
    timers = 0; waits = [];
    for (const n of await Promise.all(Array.from({ length: 8 }, length))) if (n !== 2 ** 24) console.log('wrong');
    console.log(timers + waits.length > 8 * 40); // they share each turn, so there are more of them`;
  const before = (scheduler) => `const { setTimeout: real, setImmediate } = globalThis; globalThis.timers = 0; globalThis.waits = []; performance.now = () => 0; // it stands still in workerd
    globalThis.setTimeout = (...args) => { timers++; return real(...args); }; globalThis.scheduler = ${scheduler};`;
  for (const scheduler of ['undefined', '{ postTask() {} }']) assert.equal(inWorker(script, before(scheduler)), 'true 17 true 0\ntrue\n');
  assert.equal(inWorker(script, before('{ wait(ms) { waits.push(ms); return new Promise(setImmediate); } }')), 'true 0 true 17\ntrue\n');
  // at the top level of a Worker's own module there is no waiting, and nobody to wait for
  assert.equal(inWorker(script, before('{ async wait(ms) { waits.push(ms); throw new Error("Disallowed operation called within global scope"); } }')), 'true 0 true 17\ntrue\n');
});

test('and many that begin at the same time share the first turns too, and none waits much longer than the others', { skip: 'Bun' in globalThis && 'needs module hooks' }, () => {
  const out = inWorker(`
    import zlib from 'node:zlib';
    const data = zlib.deflateSync(Buffer.alloc(2 ** 20)), many = 200;
    let since = 0, most = 0, all = 0;
    const chance = () => { most = Math.max(most, since); since = 0; if (all < many * 2 ** 20) scheduler.wait(0).then(chance); };
    scheduler.wait(0).then(chance);
    await Promise.all(Array.from({ length: many }, () => { const mine = { turns: 0 }; return who.run(mine, async () => { for await (const { length } of new Blob([data]).stream().pipeThrough(inflateStream('zlib'))) { all += length; since += length; mine.turns = 0; } }); }));
    console.log(all / 2 ** 20, most / 2 ** 20, longest);`, `
    const { AsyncLocalStorage } = await import('node:async_hooks');
    globalThis.who = new AsyncLocalStorage();
    globalThis.longest = 0;
    performance.now = () => 0;
    globalThis.scheduler = { wait: () => { const mine = who.getStore(); if (mine) longest = Math.max(longest, ++mine.turns); return new Promise(setImmediate); } };`), [all, most, longest] = out.split(' ').map(Number);
  assert.equal(all, 200);
  assert(most > 0.5 && most < 2.5, `${most} MiB in one turn, of which each stream would do 1`);
  assert(longest <= 20, `one has waited ${longest} turns for a step, and 200 steps fit into 13`);
});

test('and one whose turns come late does not wait ever longer', { skip: 'Bun' in globalThis && 'needs module hooks' }, () => {
  // As in a Durable Object that is busy with its storage. In the meantime it sees each of the others come many times, and must not take them for a crowd.
  const out = inWorker(`
    import zlib from 'node:zlib';
    const bomb = zlib.deflateSync(Buffer.alloc(2 ** 22 - 1e5)), data = zlib.deflateSync(Buffer.alloc(2 ** 20, 'request '));
    let over = false, asks = 0;
    const inflate = async (data) => { for await (const _ of new Blob([data]).stream().pipeThrough(inflateStream('zlib'))); };
    for (let i = 0; i < 20; i++) (async () => { while (!over) await inflate(bomb); })();
    who.run('late', async () => { while (asks < 5) await inflate(data); }).then(() => { over = true; console.log(asks); process.exit(); });
    globalThis.asked = () => { if (++asks > 100) { console.log('more than 100'); process.exit(); } };`, `
    const { AsyncLocalStorage } = await import('node:async_hooks');
    globalThis.who = new AsyncLocalStorage();
    performance.now = () => 0;
    const turns = async (n) => { while (n--) await new Promise(setImmediate); };
    globalThis.scheduler = { wait: () => { if (!who.getStore()) return turns(1); asked(); return turns(50); } };`);
  assert(Number(out) >= 5, `${out.trim()} turns for 1 MiB`);
});

test('the examples in the README print what they say', () => {
  const examples = [...read('README.md').matchAll(/^```js\n(.*?)^```$/gms)].map(([, code]) => code);
  assert(examples.length >= 4);
  for (const code of examples) {
    const said = [...code.matchAll(/^ *console\.log\(.*\);? +\/\/ (.*)$/gm)].map(([, comment]) => comment).join(', ');
    assert.equal(node('--input-type=module', '--eval', code).trim().replaceAll('\n', ', '), said);
  }
});

test('the example for streams fails in one place when the stream is bad', () => {
  const code = [...read('README.md').matchAll(/^```js\n(.*?)^```$/gms)].map((m) => m[1]).find((c) => c.includes('pipeTo')), good = "deflateSync('x'.repeat(1e6))";
  assert(code.includes(good));
  const [, imports, rest] = /^((?:import [^\n]*\n)+)(.*)$/s.exec(code.replace(good, "'not compressed at all'"));
  const script = `${imports} process.on('unhandledRejection', () => console.log('unhandled'));\ntry {${rest}} catch (error) { console.log(error.code); }`;
  assert.equal(node('--input-type=module', '--eval', script), 'CORRUPT\n');
});

test('DecompressionStream never gives you what follows a stream, as the README says', async () => {
  const plain = 'one stream', compress = /** @type {const} */ ([['deflate', zlib.deflateSync], ['gzip', zlib.gzipSync], ['deflate-raw', zlib.deflateRawSync]]);
  for (const [format, sync] of compress) for (const cut of [false, true]) {
    const parts = [sync(plain), Buffer.from('the next record')], chunks = cut ? parts : [Buffer.concat(parts)];
    let text = '', failed = false;
    // on Node 22 there is no error for raw deflate
    try { for await (const chunk of ReadableStream.from(chunks).pipeThrough(new DecompressionStream(format))) text += Buffer.from(chunk).toString('latin1'); } catch { failed = true; }
    assert(failed ? plain.startsWith(text) : text === plain, `${format}: ${text}`);
  }
});

test('the sizes in the README are those of this build', () => {
  const readme = read('README.md'), number = (pattern) => Number(pattern.exec(readme)[1].replaceAll(',', ''));
  assert.equal(number(/ is ([\d.]+) KB of WebAssembly/), Math.round(wasm.length / 1000));
  assert.equal(number(/ a fixed (\d+) KiB/) * 1024, new zlibwasm.Inflater().memory.length);
  assert(Math.abs(read('src/inflate.wat').split('\n').length - number(/the whole decoder, ([\d,]+) lines/)) < 5);
  assert(Math.abs(read('tools/wat.js').split('\n').length - number(/assembler in (\d+) lines/)) < 5);
});

test('the speeds in the README are those in bench/race/results', () => {
  const readme = read('README.md'), table = readme.slice(readme.indexOf('| | mean | worst | best |')).split('\n\n')[0].split('\n').slice(2);
  /** what race.js printed: group, contender, column @param {string} file @returns {Record<string, Record<string, Record<string, string>>>} */
  const results = (file) => Object.fromEntries(read(`bench/race/results/${file}`).trim().split('\n\n').slice(1).map((section) => {
    const [title, head, ...rows] = section.split('\n'), cells = (line) => line.slice(26).trim().split(/\s+/), columns = cells(head), of = {};
    let who = '';
    for (const line of rows) { // speeds of one contender, and in the next line how much faster zlibwasm is
      const name = line.slice(0, 26).trim(), values = Object.fromEntries(cells(line).map((v, i) => [columns[i], v]));
      if (name) of[who = name] = { speed: values.Silesia }; else Object.assign(of[who], values);
    }
    return [title.split(':')[0], of];
  }));
  const whole = results('whole-node24.txt'), streams = results('streams-node24.txt');
  const groups = { 'a whole .gz file': whole['gzip, whole file'], 'size not known': whole['size not known'], 'size known': whole['size known'], 'one web stream': streams['one stream, input in chunks of 64 KiB'] };
  const names = [["Node's zlib, `chunkSize`", 'node:zlib, 1 MiB chunks'], ['size given', 'node:zlib, size given'], ["Node's zlib", 'node:zlib'], ['Blood', 'blood 0.0.23, in Wasm'], ['pako', 'pako'], ['fflate', 'fflate'], ['libdeflate', 'libdeflate 64-bit, in Wasm'], ['DecompressionStream', 'DecompressionStream'], ['createInflate`, `chunkSize`', 'createInflate, 1 MiB'], ['createInflate', 'createInflate']];
  let group, rows = 0;
  for (const line of table) {
    const [, first, ...cells] = line.split('|').map((cell) => cell.trim());
    if (first.startsWith('**')) { group = Object.entries(groups).find(([title]) => first.includes(title))?.[1]; assert(group, first); continue; }
    const row = group[names.find(([words]) => first.includes(words))[1]];
    assert.deepEqual(cells.slice(0, 3), ['mean', 'worst', 'best'].map((column) => (Math.round(Number(row[column]) * 100 / 10) / 10).toFixed(1)), first);
    rows++;
  }
  assert(rows >= 12);
  // the picture
  const zlibFirst = [whole['size not known'], whole['gzip, whole file']], speeds = ['zlibwasm', 'node:zlib', 'blood 0.0.23, in Wasm'].map((who) => zlibFirst.map((of) => of[who].speed));
  assert.deepEqual(/zlibwasm (\d+) and (\d+), Node's zlib (\d+) and (\d+), Blood in WebAssembly (\d+) and (\d+)"/.exec(readme).slice(1), speeds.flat());
  for (const mode of ['light', 'dark']) assert.deepEqual([...read(`bench/race/results/speed-${mode}.svg`).matchAll(/font-weight="600">(\d+)</g)].map(([, n]) => n), speeds.flat());
  // "faster than the C zlib inside Node": on every file, with both versions of Node, as both come
  for (const file of ['whole-node22.txt', 'whole-node24.txt']) for (const group of ['size not known', 'gzip, whole file']) assert(Number(results(file)[group]['node:zlib'].worst) > 1, `${file}: ${group}`);
});

test('the profiler finds the library in a folder with a space in its name', { skip: 'Bun' in globalThis && 'needs the profiler of Node' }, () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zlibwasm with a space ')), out = path.join(folder, 'profile');
  try {
    for (const name of ['package.json', 'src', 'lib', 'tools', 'bench', 'tests/streams.js']) fs.cpSync(new URL(name, root), path.join(folder, name), { recursive: true });
    node(path.join(folder, 'bench/profile.js'), '--only=zeros', '--seconds=0.01', `--out=${out}`);
    assert(fs.readdirSync(out).length > 0);
  } finally { fs.rmSync(folder, { recursive: true }); }
});

test('the benchmark does not take a short sample of machine code for a whole one', () => {
  // as where Node is a small program that loads libnode.so
  const script = (only) => `
    Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(fileURLToPath(new URL('build.js', root)))} });
    const { workloads } = await import('./bench/workloads.js');
    try { console.log(workloads({ only: '${only}', scale: 1 / 64 }).length); } catch (error) { console.log(error.message); }`;
  assert.match(node('--input-type=module', '--eval', script('machine code')), /build\.js is too small/);
  assert.match(node('--input-type=module', '--eval', script('small streams')), /build\.js is too small/);
  assert.equal(node('--input-type=module', '--eval', script('zeros')), '1\n'); // needs none
});
