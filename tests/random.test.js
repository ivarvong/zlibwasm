// Random streams, sound and damaged, against zlib. A sample: tests/fuzz.js runs
// the same for as long as you like.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Inflater } from '../lib/index.js';
import { constants } from '../tools/wat.js';
import { boundsChecked } from './bounds.js';
import { check } from './check.js';
import { random, randomCase } from './streams.js';
import { checkWhole, copies } from './whole.js';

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

test('random streams with much behind them, in memory that grows by a page at a time and not for long', () => {
  const r = random(21);
  let far = 0;
  for (let i = 0; i < 500; i++) if (checkWhole(r, randomCase(r)) > 100000) far++;
  assert(far > 10, `${far}`); // these leave the first 192 KiB
});

test('wherever the output is when the window has to move, none of it is lost', () => {
  // Zeros first, as many as it takes to leave from 1100 down to 940 bytes of room when the input so far is used up. The window moves below 1024.
  const noise = random(3).bytes(70000), rest = zlib.deflateRawSync(noise, { level: 0 }), { PAGES, WB } = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8')), rooms = new Set();
  for (let zeros = 18000; zeros < 23000; zeros += zeros > 19350 && zeros < 21800 ? 1 : 50) {
    const front = zlib.deflateRawSync(Buffer.alloc(zeros), { finishFlush: zlib.constants.Z_SYNC_FLUSH }), data = Buffer.concat([front, rest]);
    rooms.add(PAGES * 65536 - WB - zeros - (4096 + 65536 - front.length - 5 * Math.ceil((4096 + 65536 - front.length) / 65540)));
    const { output } = copies[0]((/** @type {any} */ library) => library.inflateSync(data, 'raw'));
    assert(noise.equals(output.subarray(zeros)) && output.findIndex((/** @type {number} */ byte) => byte) >= zeros, `${zeros}`);
  }
  for (let room = 1020; room < 1028; room++) assert(rooms.has(room), `${room}`);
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
