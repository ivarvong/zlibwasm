// Compare one stream's fate with the reference, whichever way it is cut up.
import assert from 'node:assert/strict';
import { reference } from './streams.js';

const KIND = { TRUNCATED: 'truncated', CORRUPT: 'corrupt', NEEDS_DICTIONARY: 'corrupt' };

/**
 * Inflate the stream at the start of `data` with an Inflater, `piece()` bytes
 * at a time with a budget of `budget()`. Every step is checked against its
 * contract. Returns the same as `reference`, plus the error's code.
 */
export function run(inflater, data, format, { piece = () => Infinity, budget = () => 65536, ...options } = {}) {
  inflater.reset();
  inflater.start(format, options);
  const parts = [];
  let at = 0, produced = 0, consumed = 0, idle = 0;
  for (;;) {
    const most = budget(), before = inflater.unread.length;
    let state, code;
    try { state = inflater.step(most); } catch (error) { if (!KIND[error.code] && error.code !== 'OUTPUT_LIMIT' && error.code !== 'SIZE_MISMATCH') throw error; ({ code } = error); }
    const { output } = inflater, used = before - inflater.unread.length;
    parts.push(Buffer.from(output));
    produced += output.length;
    consumed += used;
    assert(output.length <= most && used <= most, `a step of ${most} read ${used} and made ${output.length} bytes`);
    assert.equal(inflater.produced, produced);
    if (code) return { kind: KIND[code] ?? 'limit', code, output: Buffer.concat(parts) };
    assert.equal(inflater.consumed, consumed);
    if (state === 'done') return { kind: 'done', output: Buffer.concat(parts), consumed };
    idle = state === 'more' && !used && !output.length ? idle + 1 : 0;
    assert(idle < 1, 'a step without progress');
    if (state === 'more') continue;
    assert.equal(inflater.unread.length, 0, 'asks for input although there is some');
    if (at >= data.length) return { kind: 'truncated', code: 'TRUNCATED', output: Buffer.concat(parts) };
    at += inflater.push(data.subarray(at, at + piece()));
  }
}

/** The ways to cut: whole; random pieces; and, for small input, single bytes. */
const cuts = (r, data) => {
  const a = 1 + r(700), b = 1 + r(3000);
  return [{}, { piece: () => 1 + r(a), budget: () => 1 + r(b) }, ...(data.length < 3000 ? [{ piece: () => 1, budget: () => 1 }] : [])];
};

/** Assert that `data` fares as the reference says, for every way to cut it. Returns the reference's verdict and the error code. */
export function check(r, inflater, { data, format }) {
  let expected = reference(data, format), code;
  for (const cut of cuts(r, data)) {
    const got = run(inflater, data, format, cut);
    // Node reads gzip members one after the other. If this one is complete it
    // must be complete for Node too, and not one byte earlier.
    if (format === 'gzip' && got.kind === 'done') {
      expected = reference(data.subarray(0, got.consumed), format);
      assert.equal(reference(data.subarray(0, got.consumed - 1), format).kind, 'truncated');
    }
    assert.equal(got.kind, expected.kind);
    if (got.kind === 'done') {
      assert.equal(got.consumed, expected.consumed);
      assert(got.output.equals(expected.output), 'the output differs');
      if (r(3) === 0) limits(r, inflater, data, format, got, cut);
    }
    if (code) assert.equal(got.code, code); else ({ code } = got);
  }
  return { kind: expected.kind, code, bytes: expected.output?.length ?? 0 };
}

function limits(r, inflater, data, format, { output }, cut) {
  const n = output.length, less = r(n);
  assert.equal(run(inflater, data, format, { ...cut, maxOutput: n }).kind, 'done');
  assert.equal(run(inflater, data, format, { ...cut, expectedSize: n }).kind, 'done');
  assert.equal(run(inflater, data, format, { ...cut, expectedSize: n + 1 + r(9) }).code, 'SIZE_MISMATCH');
  if (!n) return;
  const cutShort = run(inflater, data, format, { ...cut, maxOutput: less });
  assert.equal(cutShort.code, 'OUTPUT_LIMIT');
  assert(cutShort.output.equals(output.subarray(0, less)), 'the output up to the limit differs');
  const tooLong = run(inflater, data, format, { ...cut, expectedSize: less });
  assert.equal(tooLong.code, 'SIZE_MISMATCH');
  assert(tooLong.output.equals(output.subarray(0, less)), 'more output than was expected');
}
