// Strip TypeScript types (Node's built-in stripper; erasable syntax only) so
// the same sources run in Node, Workers and Durable Objects as plain ESM.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
const root = path.dirname(fileURLToPath(import.meta.url));
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
for (const f of fs.readdirSync(path.join(root, 'ts')).filter(f => f.endsWith('.ts'))) {
  const js = stripTypeScriptTypes(fs.readFileSync(path.join(root, 'ts', f), 'utf8'), { mode: 'transform' }).replace(/(from\s+'[.\/\w-]+)\.ts'/g, "$1.mjs'");
  fs.writeFileSync(path.join(root, 'dist', f.replace(/\.ts$/, '.mjs')), js);
}
console.log('dist/*.mjs written');
