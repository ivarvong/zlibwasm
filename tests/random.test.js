// Random streams, sound and damaged, against zlib. A sample: tests/fuzz.js runs
// the same for as long as you like.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Inflater } from '../lib/index.js';
import { boundsChecked } from './bounds.js';
import { check } from './check.js';
import { random, randomCase } from './streams.js';

// In parts, because Bun gives a test five seconds.
for (const seed of [2, 12, 22, 32, 42, 52]) test(`random streams, as shipped, seed ${seed}`, () => {
  const r = random(seed), inflater = new Inflater();
  for (let i = 0; i < 250; i++) check(r, inflater, randomCase(r));
});

for (const seed of [3, 13]) test(`random streams, with every memory access checked, seed ${seed}`, () => {
  const { inflater: checked, stats } = boundsChecked(), r = random(seed);
  for (let i = 0; i < 125; i++) check(r, checked, randomCase(r));
  assert(stats.checked > 4e5);
});

test('the memory check does catch a stray access', () => {
  const { policy } = boundsChecked, data = zlib.deflateSync('a match, a match');
  const run = (rules) => { const { inflater } = boundsChecked(rules); inflater.push(data); inflater.start('zlib'); return inflater.step(); };
  const without = (name, rule) => run({ ...policy, [name]: rule });
  assert.equal(run(policy), 'done');
  assert.throws(() => without('step i32.store8', [[], []]), /\$step i32\.store8 writes 1 bytes at 0x/);
  assert.throws(() => without('fast v128.store', [[], []]), /\$fast v128\.store writes 16 bytes at 0x/);
  assert.throws(() => without('step i64.load8_u', [[], []]), /\$step i64\.load8_u reads 1 bytes at 0x/);
  assert.throws(() => without('step i32.load8_u', [policy['step i32.load8_u'][0].slice(1), []]), /\$step i32\.load8_u reads 1 bytes at 0x/);
});
