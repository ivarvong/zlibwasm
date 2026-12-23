// The library against tests/rfc.js, which was written from the RFCs alone: small worlds of streams, tried without exception.
// The same worlds in full: node tests/exhaustive.js
import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { decode } from './rfc.js';
import { body, zlibWrap } from './rfc-encode.js';
import { Judge, completeCodes, worlds } from './worlds.js';

const small = {
  'every string of up to two bytes': worlds.strings({ bytes: 2 }),
  'every pattern of 12 bits in a block with fixed codes': worlds.fixed({ bits: 12 }),
  'zlib and gzip headers': worlds.headers({ step: 151 }),
  'every code length code of six symbols with up to 2 bits': worlds.codeLengthCodes({ longest: 2 }),
  'every code of five symbols with up to 3 bits': worlds.fewSymbols({ longest: 3 }),
  'every complete code of up to 7 symbols, and spoilt ones': worlds.completeCodes({ most: 7 }),
  'every length at distances up to 128': worlds.symbols({ distances: 14 }),
  'every cut and every turned bit of two streams': worlds.cuts({ streams: 2, size: 3 }),
  'long streams': worlds.long({ streams: 3 }),
  'unusual streams': worlds.random({ streams: 100 }),
};
for (const [name, world] of Object.entries(small)) {
  test(name, () => {
    const judge = new Judge();
    for (const stream of world) judge.check(...stream);
    assert.deepEqual(judge.differences.slice(0, 5), []);
    assert.ok(judge.count.done > 0);
  });
}

test('the reference reads what zlib writes, and says what is wrong with a stream', () => {
  const text = Buffer.from('a slow decoder, a very slow decoder, a very very slow decoder');
  for (const [format, data] of Object.entries({ raw: deflateRawSync(text), zlib: deflateSync(text), gzip: gzipSync(text) })) {
    const { kind, output, consumed } = decode(format, Buffer.concat([data, text]));
    assert.deepEqual([kind, Buffer.from(output).toString(), consumed], ['done', text.toString(), data.length]);
  }
  const why = (blocks, options) => decode('raw', body(blocks, options)).why;
  assert.equal(why([{ stored: [1], nlen: 0 }]), 'stored length and its complement');
  assert.equal(why([{ fixed: [1, [3, 2]] }]), 'distance too far back');
  assert.equal(why([{ fixed: [1, { symbol: 286 }] }]), 'length symbol 286 or 287');
  assert.equal(why([{ fixed: [1, { symbol: 257, distance: 30 }] }]), 'distance symbol 30 or 31');
  assert.equal(why([{ bits: '111' }]), 'block type 3');
  assert.equal(decode('zlib', zlibWrap(body([{ stored: [] }]), 1, { id: 5 })).why, 'needs a dictionary');
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => [...completeCodes(n)].length), [1, 1, 2, 3, 5, 9, 16, 28, 50]); // OEIS A002572
});
