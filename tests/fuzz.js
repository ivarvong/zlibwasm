// Differential fuzzing against Node's zlib, as long as you like.
//   node tests/fuzz.js [--seconds=60] [--seed=1] [--bounds] [--python]
// --bounds runs the module with every memory access checked (tests/bounds.js);
// --python has Python's zlib judge the same streams as well.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Inflater, crc32, inflateSync } from '../lib/index.js';
import { check } from './check.js';
import { random, randomCase, widest } from './streams.js';
import { checkWhole } from './whole.js';

const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? otherwise;
const seconds = Number(option('seconds', 60)), seed = Number(option('seed', 1));
if (!(seconds > 0) || !Number.isInteger(seed)) throw new Error('usage: node tests/fuzz.js [--seconds=60] [--seed=1] [--bounds] [--python]');
const inflater = process.argv.includes('--bounds') ? (await import('./bounds.js')).boundsChecked().inflater : new Inflater();
const python = process.argv.includes('--python') && spawn('python3', [fileURLToPath(new URL('python.py', import.meta.url))], { stdio: ['pipe', 'inherit', 'inherit'] });

const r = random(seed), count = { streams: 0, done: 0, truncated: 0, corrupt: 0, bytes: 0 };
const end = Date.now() + seconds * 1000;
do {
  const c = randomCase(r);
  let verdict;
  try { verdict = check(r, inflater, c); checkWhole(r, c); } catch (error) {
    console.error(`seed ${seed}, stream ${count.streams}, ${c.format}: ${c.data.toString('hex').slice(0, 2000)}`);
    throw error;
  }
  count.streams++;
  count[verdict.kind]++;
  count.bytes += verdict.bytes;
  if (python) {
    const { output, consumed } = verdict.kind === 'done' ? inflateSync(c.data, c.format, { maxOutput: Infinity }) : { output: new Uint8Array(0), consumed: 0 };
    const claim = Buffer.alloc(14);
    claim.writeUInt8(['zlib', 'gzip', 'raw'].indexOf(c.format), 0);
    claim.writeUInt8(['done', 'truncated', 'corrupt'].indexOf(verdict.kind), 1);
    [consumed, crc32(output), c.data.length].forEach((n, i) => claim.writeUInt32LE(n, 2 + 4 * i));
    if (!python.stdin.write(Buffer.concat([claim, c.format === 'zlib' ? widest(c.data) : c.data]))) await once(python.stdin, 'drain');
  }
  if (count.streams % 100 === 0) await new Promise((done) => setImmediate(done)); // or Node keeps the memory of every zlib stream
} while (Date.now() < end);
console.log(`seed ${seed}: ${JSON.stringify(count)}, no difference from zlib ${process.versions.zlib}`);
if (python) { python.stdin.end(); const [code] = await once(python, 'exit'); process.exitCode = code ?? 1; } // null if a signal killed it
