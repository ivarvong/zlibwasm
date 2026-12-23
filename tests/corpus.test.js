// The inputs that tests/evolve.js found, once more: together they take every path
// through the module, and each fares as zlib says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Inflater } from '../lib/index.js';
import { boundsChecked } from './bounds.js';
import { behaviour, judge, read } from './evolve.js';
import { probed, probes } from './probes.js';
import { random } from './streams.js';

const corpus = read(fs.readFileSync(new URL('corpus.txt', import.meta.url), 'utf8'));

/** Paths that no input can take, and why. */
const DEAD = [
  // step has made sure that the end code has a length, so there is a longest code
  /^\$build:\d+ yes \(i32\.eqz \(local\.get \$max\)\)/,
  // symbols 30 and 31 exist only in the fixed code, whose distances all have 5 bits: none is in a second level
  /^\$fast:\d+ taken \(br_if \$nodist \(i64\.ne \(i64\.and \(local\.get \$e\) \(i64\.const 16384\)\)/,
];

test('the corpus takes every path', () => {
  const subject = probed(), { exports, hits } = subject, taken = new Set();
  const note = () => hits.forEach((n, i) => { if (n) taken.add(i); });
  note(); // what making an instance does
  subject.clear();
  // the Inflater never asks for the first three, and the search has no need of the last
  assert.deepEqual([exports.commit(65537), exports.skip(1), exports.start(3, 0, 0, 0), exports.skip(0)], [-60, -60, -60, 0]);
  note();
  for (const input of corpus) { behaviour(subject, input, () => {}); note(); }
  const dead = ({ name }) => DEAD.some((what) => what.test(name)), paths = probes.map(({ name, near }, i) => ({ name, near, taken: taken.has(i) })).filter(({ near }) => !near);
  assert.deepEqual(paths.filter((path) => !path.taken && !dead(path)), []);
  assert.deepEqual(paths.filter((path) => path.taken && dead(path)), [], 'not dead after all');
});

test('the corpus fares as zlib says, as shipped and with every memory access checked', () => {
  const shipped = new Inflater(), { inflater: checked } = boundsChecked();
  for (const input of corpus) judge(input, checked, shipped, random(1));
});
