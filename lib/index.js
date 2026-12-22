// Entry for Node, browsers, Bun and Deno. The module is compiled from bytes
// embedded in JavaScript, so there is no file to fetch or to configure.
import { provide } from './zlibwasm.js';
import bytes from './inflate-bytes.js';

provide(() => new WebAssembly.Module(bytes()));

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
