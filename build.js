// node build.js          src/inflate.wat -> lib/inflate.wasm and lib/inflate-bytes.js
// node build.js --check  fail if those two are not what the source assembles to
// node build.js --wat    print the source as standard WAT, constants replaced
import fs from 'node:fs';
import { parse, assemble, expand } from './tools/wat.js';

const [option, ...others] = process.argv.slice(2);
// `--chek` must not build, and say that all is well
if (others.length || ![undefined, '--check', '--wat'].includes(option)) { console.error('usage: node build.js [--check | --wat]'); process.exit(2); }

const file = (path) => new URL(path, import.meta.url);
// fatal: in a file that is not UTF-8, the bytes of a string would become others
const wat = expand(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file('src/inflate.wat'))));
const wasm = Buffer.from(assemble(parse(wat)));
new WebAssembly.Instance(new WebAssembly.Module(wasm)); // the assembler leaves the types to the engine, and whether the data fits into the memory: throws if not
const js = `// Made by build.js from src/inflate.wat: lib/inflate.wasm in base64.
const base64 = '${wasm.toString('base64')}';
export default () => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
`;
const outputs = { 'lib/inflate.wasm': wasm, 'lib/inflate-bytes.js': Buffer.from(js) };

if (option === '--wat') process.stdout.write(wat);
else {
  for (const [path, content] of Object.entries(outputs)) {
    if (option !== '--check') fs.writeFileSync(file(path), content);
    else if (!content.equals(fs.readFileSync(file(path)))) { console.error(`${path} is out of date: run node build.js`); process.exitCode = 1; }
  }
  if (!process.exitCode) console.log(`lib/inflate.wasm: ${wasm.length} bytes`);
}
