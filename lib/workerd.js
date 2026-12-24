// Entry for Cloudflare Workers, which may not compile WebAssembly at run time:
// the bundler ships the .wasm file and the import is a WebAssembly.Module.
import { provide } from './zlibwasm.js';
import module from './inflate.wasm';

// Not with a timer: from compatibility date 2026-08-04 the shortest takes 2 ms, and a stream takes no longer for the 4 MiB before it.
/** @param {() => void} fn */
function turn(fn) {
  const { scheduler } = /** @type {any} */ (globalThis);
  if (scheduler?.wait) scheduler.wait(0).then(fn); else setTimeout(fn);
}

provide(() => module, turn);

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
