// node build.js          src/inflate.wat -> lib/inflate.wasm and lib/inflate-bytes.js
// node build.js --check  fail if those two are not what the source assembles to
// node build.js --wat    print the source as standard WAT, constants replaced
import fs from 'node:fs';
import { parse, assemble, expand } from './tools/wat.js';

const file = (path) => new URL(path, import.meta.url);
const wat = expand(fs.readFileSync(file('src/inflate.wat'), 'utf8'));
const wasm = Buffer.from(assemble(parse(wat)));
new WebAssembly.Module(wasm); // the assembler leaves the types to the engine: throws if they are wrong
const js = `// Made by build.js from src/inflate.wat: lib/inflate.wasm in base64.
const base64 = '${wasm.toString('base64')}';
export default () => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
`;
const outputs = { 'lib/inflate.wasm': wasm, 'lib/inflate-bytes.js': Buffer.from(js) };

if (process.argv.includes('--wat')) process.stdout.write(wat);
else {
  for (const [path, content] of Object.entries(outputs)) {
    if (!process.argv.includes('--check')) fs.writeFileSync(file(path), content);
    else if (!content.equals(fs.readFileSync(file(path)))) { console.error(`${path} is out of date: run node build.js`); process.exitCode = 1; }
  }
  if (!process.exitCode) console.log(`lib/inflate.wasm: ${wasm.length} bytes`);
}
