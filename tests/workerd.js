// Runs tests inside workerd, the engine of Cloudflare Workers. Needs a workerd, which nothing here installs:
//   node tests/workerd.js --workerd=path/to/workerd [--date=2026-12-17] [--flags=a,b] [--memory=MiB] [--with=file,file] [--compile] [module ...] [-- arguments]
// A module is a test (tests/streams.test.js) or a command (tests/fuzz.js -- --seconds=60), and each has an isolate of its own. Without
// any, it runs the whole suite. In there lib/index.js is lib/workerd.js, so what is tested is what a Worker gets. With --compile a
// module may compile WebAssembly, which no Worker can: for tests that count on instrumented builds, such as tests/states.test.js.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url)), text = JSON.stringify;
/** All but those of the package and of this file, which are about Node, and those that load a changed copy of the library or change what is built in. */
const TESTS = () => fs.readdirSync(path.join(root, 'tests')).filter((name) => /\.test\.js$/.test(name) && !/^(package|workerd|branches|orders|leftovers)\./.test(name)).map((name) => path.join(root, 'tests', name));

// workerd has no `test` in its node:test; the tests here use no more of it than this
const NODE_TEST = `
export const tests = [];
export const test = (name, options, run) => { tests.push(typeof options === 'function' ? { name, run: options } : { name, run, skip: options.skip }); };
export default test;`;

// tests that ask for something of Node's that has another name in workerd, or none
const NODE_ONLY = {
  'makes output only when it is read': 'makes 256 MiB of input at once',
  'the event loop gets a turn for every 2 MiB, and not after each step, or for every 2 ms, if that is less': 'is about lib/index.js',
  'nor do many small chunks hold it up': 'is about lib/index.js',
  'a turn that cannot be had is an error, and not the end of the output': 'is about lib/index.js',
  'a timer stops a bomb, or several, where an event loop takes every message before any timer': 'is about lib/index.js',
  'streams do not wait for a timer in every turn, never in a hidden page, and all go on after it': 'is about lib/index.js',
  'without a clock, the bytes alone say when the event loop has its turn': 'compiles WebAssembly',
  'a stream goes on if a message gets lost, as they do in WebKit when a page is left and comes back': 'is about lib/index.js',
  'blocks are kept for the next call, but not from the garbage collector, and are not needed': 'needs a second copy of the library',
  'a Buffer that is not that of Node gets no special treatment, and there may be none': 'needs a second copy of the library',
};

const RUNNER = `
import { tests } from 'node:test';
const nodeOnly = ${text(NODE_ONLY)};
/** Why workerd cannot run this test, if it is not the library that fails. */
const lacking = (error) => error?.code === 'ERR_METHOD_NOT_IMPLEMENTED' || /No such module .node:/.test(error) ? String(error.message)
  : /No such module .*[?]/.test(error) ? 'needs a second copy of the library, for which this date is too early'
  : /disallowed.*\\n(?: +at new Module .*\\n)? +at .*\\btests[/]/.test(error?.stack) ? 'compiles WebAssembly, see --compile' : undefined;
export default { async test(controller, env) {
  const { module, args } = env.run;
  if (env.unsafe) { const { Module } = WebAssembly; WebAssembly.Module = Object.assign(function (bytes) { return env.unsafe.newWasmModule(bytes); }, { imports: Module.imports, exports: Module.exports, customSections: Module.customSections, prototype: Module.prototype }); }
  process.argv = ['workerd', '/bundle/' + module, ...args];
  let failed = 0;
  const attempt = async (name, run, skip = nodeOnly[name]) => {
    if (skip) return console.log('skip  ' + name + ': ' + skip);
    try { await run(); console.log('ok    ' + name); } catch (error) { if (lacking(error)) console.log('skip  ' + name + ': ' + lacking(error)); else { failed++; console.log('FAIL  ' + name, error); } }
  };
  await attempt(module, async () => { const { default: command } = await import(module); await command?.(); });
  for (const { name, run, skip } of tests) await attempt(name, run, skip || undefined);
  if (failed || process.exitCode) throw new Error(failed + ' failed');
} };`;

/** A command does its work at the top level of its module, where workerd allows no timers. So here is the same as a function. */
const asFunction = (source) => {
  const imports = /^import .*;$/gm;
  return `${(source.match(imports) ?? []).join('\n')}\nexport default async () => {\n${source.replace(imports, '').replace(/^export /gm, '')}\n};`;
};

/**
 * Writes a configuration for workerd into `folder`: one worker for each of { name, files, date, flags, memory, bindings, more }. `files` are
 * its own modules by name, the main one first, and all can import those of this repository by their paths. `bindings` and `more` are Cap'n Proto.
 */
export function configure(folder, workers, { v8 = [], sockets = [] } = {}) {
  const list = (items) => `[${items.join(', ')}]`, shared = { 'node:test': NODE_TEST };
  const modules = (files, dir) => Object.entries(files).map(([name, content]) => {
    const file = path.join(folder, dir, name.replace(':', '-')), kind = { '.wasm': 'wasm', '.wat': 'text', '.txt': 'text' }[path.extname(name)] ?? 'esModule';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return [name, `(name = ${text(name)}, ${kind} = embed ${text(path.relative(folder, file))})`];
  });
  for (const dir of ['lib', 'src', 'tests', 'tools']) for (const file of fs.readdirSync(path.join(root, dir))) {
    if (/(?<!\.d)\.(js|wasm|wat|txt)$/.test(file) && `${dir}/${file}` !== 'lib/index.js') shared[nameOf(path.join(dir, file))] = fs.readFileSync(path.join(root, dir, file));
  }
  const all = modules(shared, 'shared');
  const services = workers.map(({ name, files, date = '2026-12-17', flags = [], memory = 0, bindings = [], more = '' }) => `(name = ${text(name)}, worker = (
    modules = ${list([...modules(files, name), ...all.filter(([shared]) => !(shared in files))].map(([, module]) => module))},
    compatibilityDate = ${text(date)}, compatibilityFlags = ${list(flags.map(text))}, limits = (memoryMb = ${memory}), bindings = ${list(bindings)}${more}))`);
  const file = path.join(folder, 'config.capnp');
  fs.writeFileSync(file, `using Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config = (v8Flags = ${list(v8.map(text))}, services = ${list(services)}, sockets = ${list(sockets)});\n`);
  return file;
}

/** What the module from this file is called: `tests/` and its name, unless it is one of the library or the tools. */
const nameOf = (file) => /\blib\/workerd\.js$/.test(path.resolve(file)) ? 'lib/index.js' : `${/^(?:lib|src|tools)$/.exec(path.basename(path.dirname(path.resolve(file)))) ?? 'tests'}/${path.basename(file)}`;

/** Runs `workerd test` on these modules and resolves to { code, output }. */
export async function run(workerd, modules, { date, flags, memory, compile = false, more = [], args = [], say = () => {} } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zlibwasm-workerd-'));
  try {
    const config = configure(folder, modules.map((file, i) => {
      const source = fs.readFileSync(file, 'utf8'), module = nameOf(file);
      return {
        name: `${i}-${path.basename(file, '.js')}`, files: { 'runner.js': RUNNER, ...Object.fromEntries(more.map((file) => [nameOf(file), fs.readFileSync(file)])), [module]: file.endsWith('.test.js') ? source : asFunction(source) }, date, flags, memory,
        bindings: [`(name = "run", json = ${text(text({ module, args }))})`, ...(compile ? ['(name = "unsafe", unsafeEval = void)'] : [])],
      };
    }));
    // the schema of the configuration is built in
    const child = spawn(workerd, ['test', '--experimental', config], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const from of [child.stdout, child.stderr]) from.setEncoding('utf8').on('data', (data) => { output += data; say(data); });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    return { code, output };
  } finally { fs.rmSync(folder, { recursive: true }); }
}

/** Serves one worker (see `configure`) on a free port of 127.0.0.1. `log()` is what workerd has said. */
export async function serve(workerd, worker) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zlibwasm-workerd-')), config = configure(folder, [{ name: 'main', ...worker }], { sockets: ['(name = "http", address = "127.0.0.1:0", http = (), service = "main")'] });
  const child = spawn(workerd, ['serve', '--experimental', '--control-fd=3', config], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }), over = new Promise((resolve) => { child.on('close', resolve); });
  let said = '', told = '';
  for (const from of [child.stdout, child.stderr]) from.setEncoding('utf8').on('data', (data) => { said += data; });
  const port = await new Promise((resolve, reject) => {
    child.stdio[3].setEncoding('utf8').on('data', (data) => { told += data; const port = /"port": *(\d+)/.exec(told); if (port) resolve(Number(port[1])); });
    child.on('error', reject);
    over.then(() => reject(new Error(said)));
  });
  return { port, child, log: () => said, async stop() { child.kill('SIGKILL'); await over; fs.rmSync(folder, { recursive: true }); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [own, args] = process.argv.includes('--') ? [process.argv.slice(2, process.argv.indexOf('--')), process.argv.slice(process.argv.indexOf('--') + 1)] : [process.argv.slice(2), []];
  const option = (name) => own.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3), modules = own.filter((a) => !a.startsWith('--'));
  const workerd = option('workerd') ?? process.env.WORKERD;
  if (!workerd) throw new Error('usage: node tests/workerd.js --workerd=path [--date=2026-12-17] [--flags=a,b] [--memory=MiB] [--with=file,file] [--compile] [module ...] [-- arguments]');
  const { code } = await run(workerd, modules.length ? modules : TESTS(), { date: option('date'), flags: option('flags')?.split(',').filter(Boolean), memory: option('memory'), compile: own.includes('--compile'), more: option('with')?.split(','), args, say: (data) => process.stdout.write(data) });
  process.exitCode = code ?? 1;
}
