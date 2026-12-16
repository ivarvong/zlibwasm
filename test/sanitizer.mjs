// Bounds sanitizer: rewrites the built wasm with binaryen so that EVERY
// load, store, memory.copy and memory.fill first calls an imported checker
// with (address, size, kind, function).  The checker enforces a per-function
// region policy derived from the layout constants, plus two dynamic rules:
// input is never read at or beyond the committed end (in_wptr), and nothing
// outside [0, MEM) is touched.  A violation throws (and fails the test).
import fs from 'node:fs';
import path from 'node:path';
import binaryen from 'binaryen';
import { Inflater } from '../dist/index.mjs';
import { ROOT } from './lib.mjs';

const C = JSON.parse(fs.readFileSync(path.join(ROOT, 'build/consts.json')));
const R = {
  RES: [C.RES, C.RES + 48], CLMASK: [C.CLMASK, C.CLMASK + 4],
  OFFS: [C.OFFS, C.OFFS + 32], ORDER: [C.ORDER, C.ORDER + 19], LSYMTAB: [C.LSYMTAB, C.LSYMTAB + 1152], DSYMTAB: [C.DSYMTAB, C.DSYMTAB + 128],
  LENS: [C.LENS, C.LENS + C.LENS_SIZE], CLENS: [C.CLENS, C.CLENS + 19], CRCTAB: [C.CRCTAB, C.CRCTAB + 8192],
  CLFAST: [C.CLFAST, C.CLFAST + 512], CLCNT: [C.CLCNT, C.CLCNT + 32], CLSYM: [C.CLSYM, C.CLSYM + 38], CLSYMTAB: [C.CLSYMTAB, C.CLSYMTAB + 76],
  PERM: [C.PERM, C.PERM + 256], STEP: [C.STEP, C.STEP + 16], IN: [C.IN, C.IN_END], WB: [C.WB, C.WLIMIT],
};
for (const [n, base] of [['F', C.FIXED], ['D', C.DYN]]) {
  R[n + 'LCNT'] = [base + C.T_LCNT, base + C.T_LCNT + 32]; R[n + 'LSYM'] = [base + C.T_LSYM, base + C.T_LSYM + 576];
  R[n + 'MASKS'] = [base + C.T_LMASK, base + C.T_LMASK + 8];
  R[n + 'DCNT'] = [base + C.T_DCNT, base + C.T_DCNT + 32]; R[n + 'DSYM'] = [base + C.T_DSYM, base + C.T_DSYM + 64];
  R[n + 'LFAST'] = [base + C.T_LFAST, base + C.T_LFAST + (4 << C.LROOT)]; R[n + 'DFAST'] = [base + C.T_DFAST, base + C.T_DFAST + (4 << C.DROOT)];
}
const SETS_CNTSYM = ['FLCNT', 'FLSYM', 'FDCNT', 'FDSYM', 'DLCNT', 'DLSYM', 'DDCNT', 'DDSYM'];
const SETS_FAST = ['FLFAST', 'FDFAST', 'DLFAST', 'DDFAST'];
// policy: function -> { r: regions it may read, w: regions it may write }
const POLICY = {
  in_begin: { r: ['IN'], w: ['IN'] }, res_in: { r: [], w: ['RES'] }, res_out: { r: [], w: ['RES'] }, crcw: { r: ['CRCTAB'], w: [] },
  adler32: { r: ['WB', 'IN'], w: [] }, hsum: { r: [], w: [] },
  crc_init: { r: ['CRCTAB'], w: ['CRCTAB'] }, crc32: { r: ['CRCTAB', 'IN', 'WB'], w: [] },
  tab_init: { r: [], w: ['LSYMTAB', 'DSYMTAB', 'CLSYMTAB', 'PERM', 'STEP', 'LENS'] },
  build: { r: ['LENS', 'CLENS', 'OFFS', 'LSYMTAB', 'DSYMTAB', 'CLSYMTAB', 'CLCNT', 'CLSYM', 'CLFAST', ...SETS_CNTSYM, ...SETS_FAST],
           w: ['OFFS', 'CLCNT', 'CLSYM', 'CLFAST', 'CLMASK', 'FMASKS', 'DMASKS', ...SETS_CNTSYM, ...SETS_FAST] },
  slowsym: { r: SETS_CNTSYM, w: [] },
  decode: { r: [...SETS_FAST, 'LSYMTAB', 'DSYMTAB'], w: [] },
  inflate: { r: ['IN', 'WB', 'ORDER', 'LENS', 'CLFAST', 'CLMASK', 'FMASKS', 'DMASKS', 'LSYMTAB', 'DSYMTAB', 'PERM', 'STEP', ...SETS_FAST], w: ['WB', 'LENS', 'CLENS'] },
};

// Static call graph of the hand-written sources.  wasm-opt may inline a callee; a function is then
// also allowed what its inlined (no longer present) callees are allowed, transitively.
const CALLS = {
  start: ['crc_init', 'tab_init'], tab_init: ['build'], decode: ['slowsym'], adler32: ['hsum'], flush: ['adler32', 'crc32'],
  inflate: ['build', 'slowsym', 'decode', 'flush', 'crcw', 'res_out', 'crc32'],
  inf_init: ['inf_reset', 'crc32', 'res_out'], inf_start: ['inf_init', 'inflate'], inf_step: ['inflate'],
  in_begin: ['res_in'], in_commit: ['res_in'], in_reset: ['res_in'], in_skip: ['res_in'],
};
function effectivePolicy(name, present, seen = new Set()) {
  const p = POLICY[name], out = { r: new Set(p ? p.r : []), w: new Set(p ? p.w : []), has: !!p };
  for (const c of CALLS[name] || []) {
    if (present.has(c) || seen.has(c)) continue;
    seen.add(c);
    const q = effectivePolicy(c, present, seen);
    q.r.forEach(x => out.r.add(x)); q.w.forEach(x => out.w.add(x)); out.has ||= q.has;
  }
  return out;
}

export function sanitize(name) {
  const m = binaryen.readBinary(fs.readFileSync(path.join(ROOT, 'build', name + '.wasm')));
  m.setFeatures(binaryen.Features.BulkMemory | (binaryen.Features.BulkMemoryOpt || 0) | binaryen.Features.SIMD128 | binaryen.Features.NontrappingFPToInt | binaryen.Features.SignExt | binaryen.Features.MutableGlobals);
  const i32 = binaryen.i32;
  m.addFunctionImport('chk', 'san', 'chk', binaryen.createType([i32, i32, i32, i32]), i32);
  m.addFunctionImport('chk2', 'san', 'chk2', binaryen.createType([i32, i32, i32, i32]), binaryen.none);
  const exportName = new Map();
  for (let i = 0; i < m.getNumExports(); i++) { const e = binaryen.getExportInfo(m.getExportByIndex(i)); if (e.kind === binaryen.ExternalFunction) exportName.set(e.value, e.name); }
  const fnNames = []; let sites = 0;
  const kids = ['children', 'condition', 'ifTrue', 'ifFalse', 'body', 'value', 'operands', 'ptr', 'left', 'right', 'dest', 'source', 'size', 'vec', 'a', 'b', 'c'];
  for (let fi = 0; fi < m.getNumFunctions(); fi++) {
    const f = binaryen.getFunctionInfo(m.getFunctionByIndex(fi));
    if (f.module) continue;                       // imports
    const id = fnNames.length; fnNames.push(exportName.get(f.name) || f.name);
    const visit = (e) => {
      if (!e) return e;
      if (binaryen.getExpressionId(e) === binaryen.ConstId) return e;
      const info = binaryen.getExpressionInfo(e);
      for (const k of kids) {
        const v = info[k];
        if (Array.isArray(v)) v.forEach(visit); else if (typeof v === 'number' && k !== 'size' || (k === 'size' && (info.id === binaryen.MemoryCopyId || info.id === binaryen.MemoryFillId))) visit(v);
      }
      if (info.id === binaryen.LoadId || info.id === binaryen.StoreId) {
        // the optimizer folds constant bases into the offset immediate: the checker gets pointer and offset
        const isStore = info.id === binaryen.StoreId;
        const wrapped = m.call('chk', [info.ptr, m.i32.const(info.offset), m.i32.const(info.bytes), m.i32.const(id * 2 + (isStore ? 1 : 0))], i32);
        (isStore ? binaryen.Store : binaryen.Load).setPtr(e, wrapped); sites++;
      }
      return e;
    };
    // memory.copy / memory.fill: operands are side-effect free in this module, so they are duplicated into a pre-check
    const rewriteBulk = (e) => {
      const info = binaryen.getExpressionInfo(e);
      if (info.id === binaryen.BlockId) {
        const ch = info.children.map(rewriteBulk);
        for (let i = 0; i < ch.length; i++) binaryen.Block.setChildAt(e, i, ch[i]);
        return e;
      }
      if (info.id === binaryen.IfId) { binaryen.If.setIfTrue(e, rewriteBulk(info.ifTrue)); if (info.ifFalse) binaryen.If.setIfFalse(e, rewriteBulk(info.ifFalse)); return e; }
      if (info.id === binaryen.LoopId) { binaryen.Loop.setBody(e, rewriteBulk(info.body)); return e; }
      if (info.id === binaryen.MemoryCopyId) {
        sites++;
        return m.block(null, [
          m.call('chk2', [m.copyExpression(info.dest), m.copyExpression(info.size), m.i32.const(1), m.i32.const(id)], binaryen.none),
          m.call('chk2', [m.copyExpression(info.source), m.copyExpression(info.size), m.i32.const(0), m.i32.const(id)], binaryen.none), e]);
      }
      if (info.id === binaryen.MemoryFillId) {
        sites++;
        return m.block(null, [m.call('chk2', [m.copyExpression(info.dest), m.copyExpression(info.size), m.i32.const(1), m.i32.const(id)], binaryen.none), e]);
      }
      return e;
    };
    visit(f.body);
    const nb = rewriteBulk(f.body);
    if (nb !== f.body) binaryen.Function.setBody(m.getFunction(f.name), nb);
  }
  if (!m.validate()) throw new Error('sanitized module does not validate');
  const bin = m.emitBinary(); m.dispose();
  return { bin, fnNames, sites };
}

export function makeSanitized(name, { breakPolicy = false } = {}) {
  const { bin, fnNames, sites } = sanitize(name);
  const st = { checks: 0, sites, violations: 0 };
  let x = null;
  const present = new Set(fnNames);
  const pol = fnNames.map((n) => {
    const e = effectivePolicy(n, present);
    let p = e.has ? { r: [...e.r], w: [...e.w] } : null;
    if (p && breakPolicy && n === 'inflate') p = { r: p.r, w: p.w.filter(k => k !== 'WB') };
    // a function without a policy may not touch memory at all
    return p ? { r: p.r.map(k => R[k]), w: p.w.map(k => R[k]), dynIn: n === 'inflate' || n === 'crc32' } : null;
  });
  const check = (addr, size, kind, fn) => {
    st.checks++;
    size >>>= 0; if (addr < 0) addr >>>= 0;
    const p = pol[fn], end = addr + size;
    let ok = false;
    if (p) for (const [a, b] of (kind ? p.w : p.r)) if (addr >= a && end <= b) { ok = true; if (p.dynIn && a === C.IN && kind === 0 && x && end > x.in_wptr()) ok = false; break; }
    if (!ok && size === 0 && p) ok = true;          // zero-length bulk op
    if (!ok) { st.violations++; throw new Error(`sanitizer: ${fnNames[fn]} ${kind ? 'writes' : 'reads'} [0x${addr.toString(16)}, +${size}) outside its regions`); }
  };
  const k = new Inflater(new WebAssembly.Module(bin), { san: { chk: (a, off, bytes, fk) => { check((a >>> 0) + (off >>> 0), bytes, fk & 1, fk >> 1); return a; }, chk2: check } });
  x = k.x;
  return { k, st, fnNames };
}

if (process.argv[1].endsWith('sanitizer.mjs')) {
  for (const n of ['inflate', 'inflate.simd.named']) { const { st, fnNames } = makeSanitized(n); console.log(n, 'instrumented sites:', st.sites, 'checks during start:', st.checks, 'functions:', fnNames.join(',')); }
}
