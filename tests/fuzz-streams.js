// Random lives of streams (tests/lives.js), as long as you like.
//   node tests/fuzz-streams.js [--seconds=60] [--seed=1]
import { lives } from './lives.js';
import { random } from './streams.js';

const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? otherwise;
const seconds = Number(option('seconds', 60)), seed = Number(option('seed', 1));
if (!(seconds > 0) || !Number.isInteger(seed)) throw new Error('usage: node tests/fuzz-streams.js [--seconds=60] [--seed=1]');
const count = {}, end = Date.now() + seconds * 1000;
let group = seed;
do { await lives(group, 1 + random(group)(12), count); group++; } while (Date.now() < end);
console.log(`groups ${seed} to ${group - 1}: ${JSON.stringify(count)}`);
