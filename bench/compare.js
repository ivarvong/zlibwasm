// node bench/compare.js OTHER_CHECKOUT [--processes=5] [--rounds=9] [--only=text]
// Is this checkout faster than another one? Both run in the same process, by
// turns, on the workloads of bench.js at a quarter of their size (the small
// streams are the same). Shown is the ratio of their times (above 1: this one is
// faster), as the median over several processes, with the lowest and the highest. Differences below 1 or 2 percent
// are noise; compare a checkout with a copy of itself to see how much.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MiB, workloads } from './workloads.js';

const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
const other = process.argv[2], rounds = Number(option('rounds', 9)), self = fileURLToPath(import.meta.url);
if (!other || other.startsWith('--')) throw new Error('usage: node bench/compare.js OTHER_CHECKOUT [--processes=5] [--rounds=9] [--only=text]');
const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * q)];

if (process.argv.includes('--child')) {
  const libs = await Promise.all([other, path.join(path.dirname(self), '..')].map((root) => import(pathToFileURL(path.resolve(root, 'lib/index.js')).href)));
  const cases = [];
  for (const { name, streams } of workloads({ only: option('only', ''), scale: 1 / 4 })) {
    const bytes = streams.reduce((sum, { size }) => sum + size, 0), inflaters = libs.map(({ Inflater }) => new Inflater());
    const steps = (i) => () => {
      for (const { data, format } of streams) {
        const inflater = inflaters[i];
        inflater.reset();
        inflater.start(format);
        let at = inflater.push(data);
        for (let state; (state = inflater.step()) !== 'done';) if (state === 'input') at += inflater.push(data.subarray(at));
      }
    };
    const whole = (i) => () => { for (const { data, format } of streams) libs[i].inflateSync(data, format); };
    cases.push({ name: `${name}, Inflater`, bytes, run: [steps(0), steps(1)], times: [[], []] }, { name: `${name}, inflateSync`, bytes, run: [whole(0), whole(1)], times: [[], []] });
  }
  for (const { run } of cases) for (let i = 0; i < 6; i++) run[i % 2]();
  for (let round = 0; round < rounds; round++) for (const { run, times } of cases) for (const i of round % 2 ? [1, 0] : [0, 1]) {
    const start = performance.now();
    run[i]();
    times[i].push(performance.now() - start);
  }
  console.log(JSON.stringify(cases.map(({ name, bytes, times }) => [name, ...times.map((t) => bytes / MiB / quantile(t, 0.25) * 1000)])));
} else {
  /** @type {Map<string, number[][]>} */ const results = new Map();
  for (let i = 0; i < Number(option('processes', 5)); i++) {
    for (const [name, a, b] of JSON.parse(execFileSync(process.execPath, [self, ...process.argv.slice(2), '--child'], { encoding: 'utf8' }))) results.set(name, [...(results.get(name) ?? []), [a, b]]);
  }
  console.log(`${'MiB/s'.padEnd(40)}   other    this   ratio (low to high)`);
  let logs = 0;
  for (const [name, runs] of results) {
    const ratios = runs.map(([a, b]) => b / a), [a, b] = [0, 1].map((i) => quantile(runs.map((run) => run[i]), 0.5).toFixed(0).padStart(8));
    logs += Math.log(quantile(ratios, 0.5));
    console.log(`${name.padEnd(40)}${a}${b}   ${quantile(ratios, 0.5).toFixed(3)} (${quantile(ratios, 0).toFixed(3)} to ${quantile(ratios, 1).toFixed(3)})`);
  }
  console.log(`${'geometric mean'.padEnd(59)}${Math.exp(logs / results.size).toFixed(3)}`);
}
