// node bench/race/chart.js RESULTS.txt OUT_DIR
// Draws two pictures, each for light and dark pages, from what race.js printed:
// the mean speed on zlib streams and .gz files, and every file against Node's zlib
// and Blood.
import fs from 'node:fs';
import path from 'node:path';

const [from, to] = process.argv.slice(2);
if (!to) { console.error('usage: node bench/race/chart.js RESULTS.txt OUT_DIR'); process.exit(1); }
const [head, ...sections] = fs.readFileSync(from, 'utf8').trim().split('\n\n'), cells = (line) => line.slice(26).trim().split(/\s+/);
/** @type {string[]} */
let columns = [];
/** One group of contenders. @param {string} title @returns {Record<string, { speed: Record<string, string>, ratio: Record<string, string> }>} */
function read(title) {
  const [, top, ...lines] = sections.find((text) => text.startsWith(title))?.split('\n') ?? [], rows = {};
  if (!top) throw new Error(`no results for ${title}`);
  columns = cells(top);
  let who = '';
  for (const line of lines) {
    const name = line.slice(0, 26).trim(), values = Object.fromEntries(cells(line).map((v, k) => [columns[k], v]));
    if (name) rows[who = name] = { speed: values, ratio: {} }; else rows[who].ratio = values;
  }
  return rows;
}
const zlib = read('size not known'), gzip = read('gzip, whole file'), blood = Object.keys(gzip).find((name) => name.startsWith('blood')) ?? '';
const node = /Node v([\d.]+)/.exec(head)?.[1], processor = /; ([^;]*?), (\w+);/.exec(head);
const small = `Node ${node}, ${blood.replace(', in Wasm', '').replace('blood', 'Blood')}. One ${processor?.[1].replace(/\((R|TM)\)/g, '').replace(/ (Processor|@).*/, '')}.`;
const themes = {
  light: { page: '#ffffff', ink: '#191919', soft: '#666666', line: '#e2e2e2', ours: '#257de0', other: '#a3a3a3', second: '#f47230' },
  dark: { page: '#191919', ink: '#efefef', soft: '#9c9c9c', line: '#383838', ours: '#338ced', other: '#757575', second: '#e76624' },
};
const text = (x, y, size, color, what, more = '') => `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" ${more}>${what}</text>`;
const picture = (width, height, theme, title, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, 'Liberation Sans', sans-serif" role="img" aria-label="${title}"><rect width="${width}" height="${height}" fill="${theme.page}"/>${body}</svg>\n`;

for (const [mode, t] of Object.entries(themes)) {
  { // two bars each, from zero, for a phone
    const list = /** @type {const} */ ([['zlibwasm', 'WebAssembly', 'zlibwasm'], ["Node's zlib", 'C, native', 'node:zlib'], [blood.split(' ')[0].replace('b', 'B'), 'WebAssembly', blood]]);
    const kinds = /** @type {const} */ ([['zlib', zlib], ['gzip', gzip]]), top = Math.max(...list.flatMap(([, , row]) => kinds.map(([, rows]) => Number(rows[row].speed.Silesia)))), left = 400, most = 640;
    const bars = list.map(([name, kind, row], i) => {
      const y = 158 + i * 142;
      return text(60, y + 50, 36, t.ink, name, i ? '' : 'font-weight="700"') + text(60, y + 84, 24, t.soft, kind) + kinds.map(([format, rows], k) => {
        const speed = Number(rows[row].speed.Silesia), w = speed / top * most, at = y + k * 56;
        return text(left - 16, at + 34, 24, t.soft, format, 'text-anchor="end"') + `<path d="M${left} ${at}h${(w - 5).toFixed(1)}a5 5 0 0 1 5 5v40a5 5 0 0 1 -5 5h-${(w - 5).toFixed(1)}z" fill="${i ? t.other : t.ours}"/>` + text((left + w + 14).toFixed(1), at + 37, 32, t.ink, String(speed), 'font-weight="600"');
      }).join('');
    }).join('');
    fs.writeFileSync(path.join(to, `speed-${mode}.svg`), picture(1200, 675, t, 'Decompression speed: zlibwasm, the zlib inside Node, and Blood',
      text(60, 72, 42, t.ink, 'Decompression speed', 'font-weight="700"') + text(60, 114, 26, t.soft, 'MiB of output per second, on the 12 files of the Silesia corpus') + bars
      + `<line x1="${left}" y1="148" x2="${left}" y2="558" stroke="${t.soft}" stroke-width="2"/>` + text(60, 610, 23, t.soft, `Whole files, default settings, geometric mean. ${small}`) + text(60, 644, 23, t.soft, 'Each file, and how to repeat it: github.com/ivarvong/zlibwasm')));
  }
  { // every file: how many times as fast, from zero
    const series = /** @type {const} */ ([["Node's zlib (C, native)", 'node:zlib', t.other], ['Blood (WebAssembly)', blood, t.second]]);
    const names = columns.filter((c) => !['mean', 'Silesia', 'worst', 'best'].includes(c)), most = Math.ceil(Math.max(...series.flatMap(([, row]) => names.map((name) => Number(zlib[row].ratio[name]))))), left = 190, width = 900, x = (v) => left + v / most * width, top = 130, step = 34;
    const full = { 'canada.j': 'canada.json', 'citm_cat': 'citm_catalog.json', 'twitter.': 'twitter.json' }, bottom = top + names.length * step;
    const grid = Array.from({ length: most * 2 + 1 }, (_, i) => i / 2).map((v) => `<line x1="${x(v)}" y1="${top - 10}" x2="${x(v)}" y2="${bottom}" stroke="${v === 1 ? t.ink : t.line}" stroke-width="${v === 1 ? 2 : 1}"/>` + text(x(v), bottom + 26, 17, v === 1 ? t.ink : t.soft, v === 1 ? '1 = as fast' : String(v), 'text-anchor="middle"')).join('');
    const dots = names.map((name, i) => text(left - 16, top + i * step + 18, 18, t.ink, full[name] ?? name, 'text-anchor="end"') + series.map(([, row, color]) => { const v = Number(zlib[row].ratio[name]); return `<circle cx="${x(v).toFixed(1)}" cy="${top + i * step + 12}" r="8" fill="${color}" stroke="${t.page}" stroke-width="2"/>`; }).join('')).join('');
    const legend = series.map(([label, , color], i) => `<circle cx="${left + 8 + i * 270}" cy="${88}" r="8" fill="${color}"/>` + text(left + 24 + i * 270, 94, 18, t.ink, label)).join('');
    fs.writeFileSync(path.join(to, `files-${mode}.svg`), picture(1140, bottom + 80, t, 'How many times as fast zlibwasm is, file by file',
      text(24, 40, 26, t.ink, 'How many times as fast zlibwasm is, file by file', 'font-weight="700"') + text(24, 66, 17, t.soft, `Each file as one zlib stream, size not known. Right of 1, zlibwasm is faster. ${small}`) + legend + grid + dots));
  }
}
