// `inflateSync` with much input keeps its output in the module, whose memory grows for that. Here it does so in small
// steps and stops early, so that small streams get to every place where it does something else.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { reference } from './streams.js';

const module = new WebAssembly.Module(fs.readFileSync(new URL('../lib/inflate.wasm', import.meta.url)));
const KIND = { TRUNCATED: 'truncated', CORRUPT: 'corrupt', NEEDS_DICTIONARY: 'corrupt' };

/** Copies of the library in which memory grows by a page at a time, and by no more than 0 to 9 of them. Imported by path: by URL Bun takes them all for the same module. */
export const copies = await Promise.all(Array.from({ length: 10 }, async (_, pages) => {
  const { Instance } = WebAssembly, library = await import(`../lib/zlibwasm.js?whole${pages}`);
  library.provide(() => module);
  return (/** @type {(library: any) => any} */ use) => {
    // @ts-ignore
    WebAssembly.Instance = class { constructor(...args) { const { exports } = Reflect.construct(Instance, args), { memory, grow } = exports; this.exports = { ...exports, grow: () => (memory.buffer.byteLength < (3 + pages) * 65536 ? grow(1) : 0) }; } };
    try { return use(library); } finally { WebAssembly.Instance = Instance; }
  };
}));

/** The stream with something behind it, so that there is much input. It has to fare as zlib says, whatever the memory does. Returns how many bytes it made. */
export function checkWhole(r, { data, format }) {
  const input = Buffer.concat([data, r.bytes(16385 + r(9))]), run = (options) => r.pick(copies)((library) => { try { return library.inflateSync(input, format, options); } catch (error) { if (!(error instanceof library.InflateError)) throw error; return { error }; } });
  const { output, consumed, error } = run(), truth = reference(format === 'gzip' && consumed ? input.subarray(0, consumed) : input, format);
  assert.equal(error ? KIND[error.code] : 'done', truth.kind);
  if (error) return 0;
  assert.equal(consumed, truth.consumed);
  assert(truth.output.equals(output), 'the output differs');
  assert.equal(output.buffer.byteLength, output.length);
  if (r(4) === 0) assert(truth.output.equals(run({ maxOutput: output.length }).output));
  if (r(4) === 0 && output.length) assert.equal(run({ maxOutput: r(output.length) }).error?.code, 'OUTPUT_LIMIT');
  return output.length;
}
