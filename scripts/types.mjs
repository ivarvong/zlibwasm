// Emit .d.mts declarations next to dist/*.mjs from ts/*.ts.
import ts from 'typescript';
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = fs.readdirSync(path.join(root, 'ts')).filter(f => f.endsWith('.ts')).map(f => path.join(root, 'ts', f));
const out = {};
const host = ts.createCompilerHost({});
host.writeFile = (name, text) => { out[path.basename(name)] = text; };
const prog = ts.createProgram(files, { declaration: true, emitDeclarationOnly: true, allowImportingTsExtensions: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], skipLibCheck: true, strict: true }, host);
const r = prog.emit(); const diags = ts.getPreEmitDiagnostics(prog).concat(r.diagnostics);
if (diags.length) { console.error(ts.formatDiagnostics(diags, { getCanonicalFileName: f => f, getCurrentDirectory: () => root, getNewLine: () => '\n' })); process.exit(1); }
for (const [name, text] of Object.entries(out)) fs.writeFileSync(path.join(root, 'dist', name.replace(/\.d\.ts$/, '.d.mts')), text.replace(/(from\s+'\.\/[\w-]+)\.ts'/g, "$1.mjs'"));
console.log('dist/*.d.mts written:', Object.keys(out).join(' '));
