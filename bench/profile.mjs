// CPU profile helper.  usage: node --cpu-prof --cpu-prof-dir=/tmp/prof bench/profile.mjs <stream|small> [inflate|inflate.simd]
// then: node bench/profile.mjs --summarize /tmp/prof/<file>.cpuprofile
import fs from 'node:fs';
import zlib from 'node:zlib';
if (process.argv[2] === '--summarize') {
  const p = JSON.parse(fs.readFileSync(process.argv[3]));
  const self = new Map(); const dt = p.timeDeltas; const byId = new Map(p.nodes.map(n => [n.id, n]));
  let total = 0;
  p.samples.forEach((id, i) => { const n = byId.get(id), f = n.callFrame; const key = `${f.functionName || '(anonymous)'} ${f.url.startsWith('wasm') ? '[wasm]' : f.url.split('/').pop()}`; self.set(key, (self.get(key) || 0) + dt[i]); total += dt[i]; });
  for (const [k, v] of [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log(`${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`);
} else {
  // workloads: "stream" (one long zlib stream, discard) or "small" (many small streams back to back)
  const { Inflater, Format, F_DISCARD } = await import('../dist/index.mjs');
  const { loadModule, rng } = await import('../test/lib.mjs');
  const k = new Inflater(loadModule(process.argv[3] || 'inflate'));
  const src = fs.readFileSync((process.env.CORPUS_DIR || 'corpora') + '/silesia-x/samba');
  if (process.argv[2] === 'small') {
    const r = rng(5), parts = [];
    for (let i = 0; i < 20000; i++) { const n = 40 + r.int(1000), o = r.int(src.length - n); parts.push(zlib.deflateSync(src.subarray(o, o + n))); }
    const all = Buffer.concat(parts);
    for (let rep = 0; rep < 60; rep++) {
      k.reset(); let pos = 0, n = 0;
      pos += k.push(all, pos);
      for (;;) {
        let rc = k.startWith(Format.ZLIB, F_DISCARD, -1, 0, 1 << 18);
        while (rc !== 0) { if (rc === 1) { if (pos >= all.length) break; pos += k.push(all, pos); } else if (rc < 0) throw new Error('rc ' + rc); rc = k.step(1 << 18); }
        if (rc !== 0) break; n++;
        if (k.inAvail < 2 && pos < all.length) pos += k.push(all, pos);
        if (k.inAvail === 0) break;
      }
      if (n !== parts.length) throw new Error('count ' + n);
    }
  } else {
    const z = zlib.deflateSync(src);
    for (let i = 0; i < 40; i++) k.run(z, 0, { discard: true });
  }
}
