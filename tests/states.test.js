// What one stream leaves behind for the next: nothing. A sample of what
// tests/states.js does for as long as you like, and the ways out for other
// people's bytes that we could think of, one by one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Inflater } from '../lib/index.js';
import { assemble, expand, parse } from '../tools/wat.js';
import { boundsChecked } from './bounds.js';
import { Opened, calls, campaign, play, reaching, reachingJoined, shrink, source } from './states.js';
import { random, reference } from './streams.js';

const module = Opened.module(), rounds = (n) => (round) => round === n;

test('random calls fare the same on an inflater with a past', async () => { await campaign(1, Opened.from(module), Opened.from(module), rounds(60)); });

test('nor on one whose memory has grown', async () => { await campaign(4, Opened.from(module, 3), Opened.from(module, 3), rounds(40)); });

test('and no stream reads a byte that it has not written', async () => { await campaign(2, new Opened(boundsChecked().wasm), Opened.from(module), rounds(10)); });

/** Matches that start before their own stream, every way there is to take them: throws if one gets through. */
function reachBack(used) {
  const { inflater } = used, r = random(3);
  const inflate = (data, budget) => {
    inflater.reset();
    inflater.push(data);
    used.spoil(0x53);
    inflater.start('raw');
    let state = 'more', output = '';
    try { while (state === 'more') { state = inflater.step(budget); output += Buffer.from(inflater.output).toString('hex'); } } catch (error) { state = error.message; output += Buffer.from(inflater.output).toString('hex'); }
    return [state, output];
  };
  const refused = (data, plain, what) => { for (const budget of [65536, 1]) assert.deepEqual(inflate(data, budget), ['the stream is corrupt: distance reaches back before the start', plain.toString('hex')], what); };
  for (const made of [0, 1, 2, 15, 16, 31, 400]) for (const beyond of [1, 2, 16, 300, 32768 - made]) for (const more of [0, 9]) {
    const plain = r.bytes(made);
    refused(reaching(plain, made + beyond, 1, more), plain, `${made + beyond} back from ${made}`);
  }
  // 257, 273 and 285 stand for 3, 35 and 258 bytes and share an entry with their distance, 284 does not
  for (const symbol of [257, 273, 284, 285]) for (let made = 300; made < 316; made++) {
    const sound = reachingJoined(made, made, symbol), { output } = reference(sound, 'raw');
    assert(output);
    for (const budget of [65536, 1]) assert.deepEqual(inflate(sound, budget), ['done', output.toString('hex')], `all ${made} back`);
    for (const beyond of [1, 2, 300]) refused(reachingJoined(made, made + beyond, symbol), output.subarray(0, made), `${symbol}: ${made + beyond} back from ${made}`);
  }
}

test('no match reaches back before its own stream', () => reachBack(Opened.from(module)));

test('and that would be noticed at each of the places that check it', () => {
  const places = [...source.matchAll(/\(i32\.const (WHIST|WB-PLACE|WB)\)+   ;; I4/g)];
  assert.equal(places.length, 7);
  for (const { index, 0: text, 1: bound } of places) {
    const planted = source.slice(0, index) + text.replace(bound, `${bound}-1`) + source.slice(index + text.length);
    assert.throws(() => reachBack(Opened.from(Opened.module(planted))), assert.AssertionError, `nobody notices ${text} at ${index}`);
  }
});

test('a call that breaks off inside the module, as for want of stack, leaves nothing for the next stream', () => {
  // An engine may throw a RangeError wherever a function is entered. Here the $fuse says at which entry.
  const tree = parse(expand(source)), head = (x) => !Array.isArray(x) || ['export', 'param', 'result', 'local'].includes(x[0]);
  for (const field of tree[0]) if (field[0] === 'func') field.splice(field.findIndex((x) => !head(x)), 0, ...parse('(global.set $fuse (i32.sub (global.get $fuse) (i32.const 1))) (if (i32.eqz (global.get $fuse)) (then (unreachable)))'));
  tree[0].push(...parse('(global $fuse (export "fuse") (mut i32) (i32.const 0))'));
  const planted = new WebAssembly.Module(assemble(tree)), make = () => { const { exports } = new WebAssembly.Instance(planted); return { inflater: new Inflater(exports), fuse: exports.fuse }; };
  const next = zlib.deflateSync('the next stream'), before = [zlib.gzipSync('a stream that comes before the next stream'), Buffer.concat([zlib.deflateSync(Buffer.from('a stream with codes of its own '.repeat(20))), Buffer.from('and more')])];
  let { inflater, fuse } = make();
  for (const [i, data] of before.entries()) for (let entry = 1, burnt = true; burnt; entry++) {
    fuse.value = entry;
    try { inflater.push(data); inflater.start(i ? 'zlib' : 'gzip'); inflater.step(); } catch (error) { assert(error instanceof WebAssembly.RuntimeError); }
    // what `release` in lib/zlibwasm.js does, and one that breaks off there is not used again
    try { inflater.reset(); } catch { ({ inflater, fuse } = make()); continue; } finally { burnt = fuse.value <= 0; fuse.value = 0; }
    assert.equal(inflater.unread.length, 0);
    inflater.push(next);
    inflater.start('zlib');
    assert.equal(inflater.step(), 'done');
    assert.equal(Buffer.from(inflater.output).toString(), 'the next stream', `after breaking off at entry ${entry}`);
    inflater.reset();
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
  const careful = '(i32.sub (local.get $wp) (i32.const WB))))   ;; I4';
  assert.match(await find(plant(careful, careful.replace('WB', 'WB-1')), 2), /output/);
  assert.deepEqual(shrink(calls(random(1), 40).concat([['reset']], calls(random(2), 40)), (l) => l.some(([name]) => name === 'reset')), [['reset']]);
});
