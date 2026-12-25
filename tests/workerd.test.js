// The library in workerd itself, if the environment variable WORKERD says where one is. Nothing here installs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { campaign } from './workerd-requests.js';
import { run, serve } from './workerd.js';

const { WORKERD } = process.env, skip = !WORKERD ? 'no WORKERD' : 'Bun' in globalThis && 'more than the five seconds of a test in Bun; under Node it is the same workerd', HELLO = `Uint8Array.from([${[...deflateSync('hello')]}])`;
const modules = ['streams', 'context', 'lives', 'buffers', 'errors', 'steps', 'rfc'].map((name) => fileURLToPath(new URL(`${name}.test.js`, import.meta.url)));
const STREAMS = [[], ['typescript_implemented_streams']]; // workerd has two implementations

test('a sample of the suite passes in there, with both kinds of streams', { skip }, async () => {
  for (const flags of STREAMS) { const { code, output } = await run(WORKERD, modules, { flags }); assert.equal(code, 0, output); assert.equal(output.match(/PASS/g).length, modules.length); }
});

test('it needs no flag from November 2022 on, may not compile, and takes no request to start with', { skip }, async () => {
  const main = `
    import { inflateStream, inflateSync } from './lib/index.js';
    const hello = ${HELLO}, text = (bytes) => new TextDecoder().decode(bytes), { output } = inflateSync(hello, 'zlib'), before = inflateStream('zlib');
    const compile = () => { try { return new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)); } catch (error) { return error.name; } };
    export default { fetch: async () => Response.json([text(output), await new Response(new Response(hello).body.pipeThrough(before)).text(), compile(), typeof process]) };`;
  for (const [date, node] of [['2022-11-30', 'undefined'], ['2024-09-23', 'undefined'], ['2026-12-17', 'object']]) {
    const server = await serve(WORKERD, { files: { 'main.js': main }, date });
    try { assert.deepEqual(await (await fetch(`http://127.0.0.1:${server.port}`)).json(), ['hello', 'hello', 'CompileError', node]); } finally { await server.stop(); }
  }
});

test('a Worker may inflate with a stream while it starts, where nothing can wait', { skip }, async () => {
  const main = `
    import { inflateStream } from './lib/index.js';
    const { readable, writable } = inflateStream('zlib'), writer = writable.getWriter();
    let size = 0;
    for (const done of [writer.write(Uint8Array.from([${[...deflateSync(Buffer.alloc(3e6))]}])), writer.close()]) done.catch(() => {});
    for await (const { length } of readable) size += length;
    export default { fetch: () => new Response(size) };`;
  for (const date of ['2024-01-01', '2026-12-17']) {
    const server = await serve(WORKERD, { files: { 'main.js': main }, date });
    try { assert.equal(await (await fetch(`http://127.0.0.1:${server.port}`)).text(), '3000000'); } finally { await server.stop(); }
  }
});

test('many requests at once in one isolate, each with its own data', { skip }, async () => {
  for (const flags of STREAMS) { const count = await campaign(WORKERD, { flags, requests: 400 }); for (const end of ['sound', 'broken', 'hung up', 'unread', 'half']) assert(count[end] > 0, end); }
});
