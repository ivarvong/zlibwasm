// What one stream leaves behind for the next: nothing. A sample of what
// tests/states.js does for as long as you like, and the ways out for other
// people's bytes that we could think of, one by one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundsChecked } from './bounds.js';
import { Opened, calls, campaign, play, reaching, shrink, source } from './states.js';
import { random } from './streams.js';

const module = Opened.module(), rounds = (n) => (round) => round === n;

test('random calls fare the same on an inflater with a past', async () => { await campaign(1, Opened.from(module), Opened.from(module), rounds(60)); });

test('and no stream reads a byte that it has not written', async () => { await campaign(2, new Opened(boundsChecked().wasm), Opened.from(module), rounds(10)); });

test('no match reaches back before its own stream', () => {
  const used = Opened.from(module), { inflater } = used, r = random(3);
  const inflate = (budget) => {
    used.spoil(0x53);
    inflater.start('raw');
    let state = 'more', output = '';
    try { while (state === 'more') { state = inflater.step(budget); output += Buffer.from(inflater.output).toString('hex'); } } catch (error) { state = error.message; output += Buffer.from(inflater.output).toString('hex'); }
    return [state, output];
  };
  for (const made of [0, 1, 2, 15, 16, 31, 400]) for (const beyond of [1, 2, 16, 300, 32768 - made]) for (const more of [0, 9]) for (const budget of [65536, 1]) {
    const plain = r.bytes(made);
    inflater.reset();
    inflater.push(reaching(plain, made + beyond, 1, more));
    assert.deepEqual(inflate(budget), ['the stream is corrupt: distance reaches back before the start', plain.toString('hex')], `${made + beyond} back from ${made}`);
  }
});

test('a match does reach 32 KiB back, also when the window has just moved', () => {
  const plain = Buffer.from(Uint32Array.from({ length: 8192 }, (_, i) => Math.imul(i, 0x9e3779b1)).buffer), { inflater } = Opened.from(module);
  for (const budget of [65536, 40000, 999, 129]) {
    inflater.reset();
    inflater.push(reaching(plain, 32768, 700));
    inflater.start('raw', { expectedSize: 32768 + 700 * 258 });
    for (let state, made = 0; state !== 'done'; made += inflater.output.length) {
      state = inflater.step(budget);
      if (!inflater.output.every((byte, i) => byte === plain[(made + i) % 32768])) assert.fail(`other bytes at ${made}, with steps of ${budget}`);
    }
  }
});

test('the comparison does find what start forgets, and what a match can reach', async () => {
  const plant = (from, to) => { assert(source.includes(from)); return Opened.module(source.replace(from, () => to)); };
  const find = async (planted, seed) => { try { await campaign(seed, Opened.from(planted), Opened.from(planted), rounds(100)); } catch (error) { return error.message; } };
  const forgets = plant('(global.set $icrc (local.get $crc))', '(if (local.get $crc) (then (global.set $icrc (local.get $crc))))');
  const found = await find(forgets, 1), list = JSON.parse(/--ops='(.*)'/.exec(found)[1]);
  assert(list.length < 4, found);
  assert.throws(() => play(list, Opened.from(forgets), Opened.from(forgets)));
  play(list, Opened.from(module), Opened.from(module));
  assert.match(await find(plant('(i32.sub (local.get $wp) (i32.const WB)))   ;; I4', '(i32.sub (local.get $wp) (i32.const WB-1)))   ;; I4'), 4), /output/); // in the fast loop
  assert.match(await find(plant('(i32.sub (local.get $wp) (i32.const WB))))   ;; I4', '(i32.sub (local.get $wp) (i32.const WB-1))))   ;; I4'), 2), /output/); // on the careful path
  assert.deepEqual(shrink(calls(random(1), 40).concat([['reset']], calls(random(2), 40)), (l) => l.some(([name]) => name === 'reset')), [['reset']]);
});
