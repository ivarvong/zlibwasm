// Entry for Node, browsers, Bun and Deno. The module is compiled from bytes
// embedded in JavaScript, so there is no file to fetch or to configure.
import { provide } from './zlibwasm.js';
import bytes from './inflate-bytes.js';

// Browsers hold timers back, in a hidden page to one a second, so a timer is the last resort.
/** @param {() => void} fn */
function turn(fn) {
  const { setImmediate, MessageChannel } = /** @type {any} */ (globalThis);
  if (setImmediate) return setImmediate(fn);
  if (!MessageChannel) return setTimeout(fn);
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); fn(); };
  port2.postMessage(0);
}

provide(() => new WebAssembly.Module(bytes()), turn);

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
