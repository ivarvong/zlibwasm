// node bench/profile.js [--out=profile] [--lib=.] [--seconds=2] [--only=code]
// Where the time and the memory go. For each workload it writes, into --out:
//   NAME.cpuprofile    a CPU profile, for Chrome DevTools, VS Code or speedscope
//   NAME.heapprofile   what the JavaScript allocates, for Chrome DevTools
//   NAME.trace.json    every push, step and copy of one inflateSync as a span,
//                      with garbage collections and memory, for ui.perfetto.dev
// and prints a summary. --lib profiles another checkout, for before and after.
import fs from 'node:fs';
import path from 'node:path';
import { Session } from 'node:inspector/promises';
import { PerformanceObserver } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MiB, workloads } from './workloads.js';

const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
const out = option('out', 'profile'), root = path.resolve(option('lib', fileURLToPath(new URL('..', import.meta.url)))), seconds = Number(option('seconds', 2));
const load = (file) => import(pathToFileURL(path.join(root, file)).href);
fs.mkdirSync(out, { recursive: true });

// The shipped module has no names in it. This one is the same code with them,
// so that a profile says $build and not wasm-function[10].
const { provide, inflateSync, Inflater } = await load('lib/zlibwasm.js');
const { parse, assemble, expand } = await load('tools/wat.js');
const named = new WebAssembly.Module(assemble(parse(expand(fs.readFileSync(path.join(root, 'src/inflate.wat'), 'utf8'))), { names: true }));
provide(() => named);

const session = new Session();
session.connect();
const save = (name, data) => fs.writeFileSync(path.join(out, name), JSON.stringify(data));

/** Self time by function, in percent of the samples that are not idle. */
function selfTime({ nodes, samples, timeDeltas }) {
  const byId = new Map(nodes.map((n) => [n.id, n.callFrame])), time = new Map();
  let total = 0;
  samples.forEach((id, i) => {
    const { functionName, url } = byId.get(id), name = `${functionName || '(anonymous)'}${url.startsWith('wasm') ? ' (wasm)' : ''}`;
    if (name === '(idle)' || name === '(program)') return;
    total += timeDeltas[i];
    time.set(name, (time.get(name) ?? 0) + timeDeltas[i]);
  });
  return [...time].sort((a, b) => b[1] - a[1]).map(([name, t]) => [name, t / total * 100]);
}

/** Run `fn` once with every call into the inflater recorded as a span. */
async function trace(name, fn) {
  const events = [], at = () => performance.now() * 1000, wrapped = ['start', 'push', 'step', 'reset'], original = {};
  const span = (label, ts, args) => events.push({ name: label, ph: 'X', ts, dur: at() - ts, pid: 1, tid: 1, args });
  const memory = () => { const { heapUsed, external, arrayBuffers } = process.memoryUsage(); events.push({ name: 'memory, MiB', ph: 'C', ts: at(), pid: 1, args: { heapUsed: heapUsed / MiB, external: external / MiB, arrayBuffers: arrayBuffers / MiB } }); };
  for (const method of wrapped) {
    original[method] = Inflater.prototype[method];
    Inflater.prototype[method] = function (...args) {
      const start = at(), result = original[method].apply(this, args);
      span(method, start, method === 'step' ? { state: result, output: this.outputEnd - this.outputStart, consumed: this.consumed } : method === 'push' ? { bytes: result } : {});
      return result;
    };
  }
  const set = Uint8Array.prototype.set; // the copies out of the inflater, and the joining at the end
  Uint8Array.prototype.set = function (from, to) { const start = at(); set.call(this, from, to); if (from.length > 512) span(from.buffer.byteLength === 3 * 65536 ? 'copy out' : this.buffer.byteLength === 3 * 65536 ? 'copy in' : 'join', start, { bytes: from.length }); };
  const gc = new PerformanceObserver((list) => { for (const e of list.getEntries()) events.push({ name: `gc ${e.detail.kind}`, ph: 'X', ts: e.startTime * 1000, dur: e.duration * 1000, pid: 1, tid: 2 }); });
  gc.observe({ entryTypes: ['gc'] });
  memory();
  const start = at();
  fn();
  span(name, start);
  memory();
  Object.assign(Inflater.prototype, original);
  Uint8Array.prototype.set = set;
  await new Promise((done) => setTimeout(done, 20));
  gc.disconnect();
  events.push({ name: 'thread_name', ph: 'M', pid: 1, tid: 1, args: { name: 'inflate' } }, { name: 'thread_name', ph: 'M', pid: 1, tid: 2, args: { name: 'garbage collector' } });
  return events;
}

const only = option('only', '');
console.log(`Node ${process.version}, ${root}, ${named ? WebAssembly.Module.exports(named).length : 0} exports\n`);
for (const { name, streams } of workloads({ only })) {
  const file = name.replaceAll(/[^a-z0-9]+/gi, '-').toLowerCase(), all = () => { for (const { data, format } of streams) inflateSync(data, format); };
  const repeat = (ms) => { let n = 0; const start = performance.now(); do { all(); n++; } while (performance.now() - start < ms); return [n, performance.now() - start]; };
  repeat(300); // past the baseline compiler

  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 200 });
  await session.post('Profiler.start');
  const [runs, ms] = repeat(seconds * 1000);
  const { profile } = await session.post('Profiler.stop');
  save(`${file}.cpuprofile`, profile);

  await session.post('HeapProfiler.startSampling', { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  const [heapRuns] = repeat(300);
  const { profile: heap } = await session.post('HeapProfiler.stopSampling');
  save(`${file}.heapprofile`, heap);
  const sampled = (node) => node.selfSize + node.children.reduce((sum, child) => sum + sampled(child), 0);

  const before = process.resourceUsage(), [faultRuns] = repeat(300), after = process.resourceUsage();
  save(`${file}.trace.json`, { traceEvents: await trace(name, () => { for (const { data, format } of streams.slice(0, 50)) inflateSync(data, format); }) });

  const bytes = streams.reduce((sum, s) => sum + s.size, 0);
  console.log(`${name}: ${(runs * bytes / MiB / ms * 1000).toFixed(0)} MiB/s, ${(sampled(heap.head) / heapRuns / streams.length / 1024).toFixed(1)} KiB of JavaScript objects and ${((after.minorPageFault - before.minorPageFault) / faultRuns / streams.length).toFixed(1)} page faults per stream`);
  console.log(selfTime(profile).slice(0, 7).map(([fn, share]) => `  ${share.toFixed(1).padStart(5)} %  ${fn}`).join('\n'));
}
session.disconnect();
