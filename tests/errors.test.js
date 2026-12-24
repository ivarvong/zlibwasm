// What the errors say. Somebody will read them in a log, without the data at hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { InflateError, Inflater, adler32, crc32, crc32Combine, gunzipStream, gunzipSync, inflateStream, inflateSync } from '../lib/index.js';

const data = zlib.deflateSync('hello'), file = zlib.gzipSync('hello');
const started = (format, options) => { const inflater = new Inflater(); inflater.push(data); inflater.start(format, options); return inflater; };

test('what is wrong with a stream', () => {
  const twoLimits = '10 bytes expected, 5 allowed';
  for (const [run, code, message] of [
    [() => inflateSync(data.subarray(0, 9), 'zlib'), 'TRUNCATED', 'the input ends inside the stream'],
    [() => gunzipSync(file.subarray(0, 9)), 'TRUNCATED', 'the input ends inside the stream'],
    [() => inflateSync(zlib.deflateSync('x', { dictionary: Buffer.from('y') }), 'zlib'), 'NEEDS_DICTIONARY', 'the stream needs a preset dictionary, which is not supported'],
    [() => inflateSync(data, 'zlib', { maxOutput: 3 }), 'OUTPUT_LIMIT', 'the output is larger than maxOutput: more than 3 bytes'],
    [() => gunzipSync(Buffer.concat([file, file]), { maxOutput: 8 }), 'OUTPUT_LIMIT', 'the output is larger than maxOutput: more than 8 bytes'],
    [() => inflateSync(data, 'zlib', { expectedSize: 10, maxOutput: 5 }), 'OUTPUT_LIMIT', `the output is larger than maxOutput: ${twoLimits}`],
    [() => inflateSync(data, 'zlib', { expectedSize: 6 }), 'SIZE_MISMATCH', 'the output does not have the expected size: 5 bytes, not 6'],
    [() => inflateSync(data, 'zlib', { expectedSize: 3 }), 'SIZE_MISMATCH', 'the output does not have the expected size: more than 3 bytes'],
    [() => gunzipSync(Buffer.concat([file, Buffer.from('PK')])), 'TRAILING_DATA', 'there is input after the end of the stream: neither a gzip member nor zero padding'],
    [() => inflateSync(file, 'zlib'), 'CORRUPT', 'the stream is corrupt: bad header'],
    [() => { throw new InflateError('TRUNCATED'); }, 'TRUNCATED', 'the input ends inside the stream'], // as in the example in index.d.ts
  ]) assert.throws(run, (error) => { assert.deepEqual([error instanceof InflateError, error.name, error.code, error.message], [true, 'InflateError', code, message]); return true; });
});

test('what is wrong with an argument, and which one', () => {
  const inflater = new Inflater(), gone = new Uint8Array(5);
  inflater.push(new Uint8Array(4));
  structuredClone(gone.buffer, { transfer: [gone.buffer] });
  for (const [run, type, message] of [
    [() => inflateSync(null, 'zlib'), TypeError, 'expected a Uint8Array or ArrayBuffer, got null'],
    [() => crc32('text'), TypeError, 'expected a Uint8Array or ArrayBuffer, got string'],
    [() => adler32({ length: 5 }), TypeError, 'expected a Uint8Array or ArrayBuffer, got object'],
    [() => inflater.push(gone), TypeError, 'the ArrayBuffer is detached'],
    [() => inflateSync({ [Symbol.toStringTag]: 'ArrayBuffer' }, 'raw'), TypeError, 'expected a Uint8Array or ArrayBuffer, got something that calls itself one'],
    [() => inflateSync(data, 'deflate'), TypeError, "format must be 'zlib', 'gzip' or 'raw', got deflate"],
    [() => inflateSync(data, 'zlib', null), TypeError, 'options must be an object, got null'],
    [() => gunzipSync(file, 5), TypeError, 'options must be an object, got 5'],
    [() => inflateSync(data, 'zlib', []), TypeError, 'options must be a plain object'],
    [() => inflateSync(data, 'zlib', { limit: 1 }), TypeError, 'unknown option limit, expected offset, maxOutput, expectedSize'],
    [() => inflateSync(data, 'zlib', { offset: 0, maxOutput: 9, limit: 1 }), TypeError, 'unknown option limit, expected offset, maxOutput, expectedSize'],
    [() => gunzipSync(file, { offset: 1 }), TypeError, 'unknown option offset, expected maxOutput'],
    [() => inflateStream('zlib', { offset: 1 }), TypeError, 'unknown option offset, expected maxOutput, expectedSize, onTrailing'],
    [() => gunzipStream({ expectedSize: 1 }), TypeError, 'unknown option expectedSize, expected maxOutput'],
    [() => inflater.start('raw', { offset: 1 }), TypeError, 'unknown option offset, expected maxOutput, expectedSize, inputCrc'],
    [() => inflateStream('zlib', { onTrailing: 1 }), TypeError, 'onTrailing must be a function'],
    [() => inflateSync(data, 'zlib', { maxOutput: -1 }), RangeError, 'maxOutput must be a whole number of bytes, got -1'],
    [() => gunzipSync(file, { maxOutput: 1.5 }), RangeError, 'maxOutput must be a whole number of bytes, got 1.5'],
    [() => gunzipStream({ maxOutput: NaN }), RangeError, 'maxOutput must be a whole number of bytes, got NaN'],
    [() => inflateSync(data, 'zlib', { expectedSize: 2 ** 53 }), RangeError, 'expectedSize must be a whole number of bytes, got 9007199254740992'],
    [() => inflateSync(data, 'zlib', { maxOutput: Infinity, expectedSize: Infinity }), RangeError, 'expectedSize must be a whole number of bytes, got Infinity'],
    [() => inflateSync(data, 'zlib', { offset: 14 }), RangeError, 'offset must be within the 13 bytes of input, got 14'],
    [() => inflater.start('raw', { inputCrc: -1 }), RangeError, 'inputCrc must be an unsigned 32-bit number, got -1'],
    [() => crc32(data, 2 ** 32), RangeError, 'seed must be an unsigned 32-bit number, got 4294967296'],
    [() => crc32Combine(-1, 0, 0), RangeError, 'crcA must be an unsigned 32-bit number, got -1'],
    [() => crc32Combine(0, 0.5, 0), RangeError, 'crcB must be an unsigned 32-bit number, got 0.5'],
    [() => crc32Combine(0, 0, -1), RangeError, 'lengthB must be a whole number of bytes, got -1'],
    [() => started('zlib').step(0), RangeError, 'budget must be a whole number of bytes, at least 1, got 0'],
    [() => inflater.skip(5), RangeError, 'cannot skip 5 bytes, 4 are unread'],
    [() => inflater.step(), Error, 'call start() before step()'],
  ]) assert.throws(run, (error) => { assert.deepEqual([error.constructor, error.message], [type, message]); return true; });
});
