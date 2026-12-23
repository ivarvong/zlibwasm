// Tries whole small worlds of streams (tests/worlds.js) on the library and holds it to tests/rfc.js, a decoder that shares nothing with zlib.
//   node tests/exhaustive.js [world ...] [--seconds=60] [--seed=1]
// Without names it takes all worlds, half an hour or so. --seconds and --seed are for the world `random`, which has no end.
import { Judge, worlds } from './worlds.js';

const option = (name, otherwise) => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? otherwise);
const seconds = option('seconds', 60), seed = option('seed', 1);
const names = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!(seconds > 0) || !Number.isInteger(seed) || names.some((n) => !Object.hasOwn(worlds, n))) throw new Error(`usage: node tests/exhaustive.js [${Object.keys(worlds).join(' | ')}] [--seconds=60] [--seed=1]`);

for (const name of names.length > 0 ? names : Object.keys(worlds)) {
  const judge = new Judge(), start = Date.now(), end = name === 'random' ? start + seconds * 1000 : Infinity;
  for (const stream of worlds[name](name === 'random' || name === 'cuts' ? { seed } : {})) {
    judge.check(...stream);
    if (judge.differences.length >= 100 || Date.now() > end) break;
  }
  console.log(`${name}: ${JSON.stringify(judge.count)} in ${Math.round((Date.now() - start) / 1000)} s, ${judge.differences.length || 'no'} difference(s)`);
  for (const d of judge.differences.slice(0, 10)) console.log(`  ${JSON.stringify(d).slice(0, 2000)}`);
  if (judge.differences.length > 0) process.exitCode = 1;
}
