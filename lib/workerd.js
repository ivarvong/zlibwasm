// Entry for Cloudflare Workers, which may not compile WebAssembly at run time:
// the bundler ships the .wasm file and the import is a WebAssembly.Module.
import { provide } from './zlibwasm.js';
import module from './inflate.wasm';

provide(() => module);

export { Inflater, InflateError, inflateSync, gunzipSync, inflateStream, gunzipStream, crc32, adler32, crc32Combine } from './zlibwasm.js';
