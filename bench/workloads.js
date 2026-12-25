// The data that bench.js, compare.js and profile.js run on. It is part of the
// Node binary itself, or generated, so there is nothing to fetch. That makes it
// good for comparing two versions of this library, and for nothing more: the text
// is random words from a short list. Real files are in race/.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { random } from '../tests/streams.js';

export const MiB = 2 ** 20;
const WORDS = 'the of and stream window byte output input length distance block table code symbol match literal copy buffer memory state budget checksum header trailer member format zlib gzip deflate error result step loop load store shift mask bits index entry count offset base extra root fast slow path'.split(' ');
const { Z_HUFFMAN_ONLY } = zlib.constants;

/** Text of random words, JSON lines, and machine code, always the same for one version of Node. */
export function sources(r = random(1)) {
  const pieces = (n, one) => { const parts = []; for (let i = 0, size = 0; size < n; i++) { const part = one(i); parts.push(part); size += part.length; } return Buffer.from(parts.join('')); };
  return {
    r,
    text: (n) => pieces(n, () => WORDS[Math.min(r(WORDS.length), r(WORDS.length))] + r.pick([' ', ' ', ' ', ', ', '. ', '\n'])),
    json: (n) => pieces(n, (i) => JSON.stringify({ id: i, user: r.pick(WORDS) + r(1000), ok: r(9) > 0, ms: r(1e5) / 100, tags: [r.pick(WORDS), r.pick(WORDS)] }) + '\n'),
    executable() {
      const sample = fs.readFileSync(process.execPath).subarray(12 * MiB, 28 * MiB);
      if (sample.length < 16 * MiB) throw new Error(`${process.execPath} is too small to take 16 MiB of machine code from. Where Node is built with a shared library, use one that is not.`);
      return sample;
    },
  };
}

/** @returns {{ name: string, streams: { data: Buffer, size: number, format: 'zlib' | 'gzip' }[] }[]} */
export function workloads({ only = '', scale = 1 } = {}) {
  const { r, text, json, executable } = sources();
  const words = text(8 * MiB * scale), code = () => executable().subarray(0, 16 * MiB * scale);
  const list = {
    'machine code': () => [code()],
    'machine code, gzip': () => [code(), {}, 'gzip'],
    'JSON lines': () => [json(8 * MiB * scale)],
    'text': () => [words],
    'text, Huffman codes only': () => [words, { strategy: Z_HUFFMAN_ONLY }],
    'noise': () => [r.bytes(8 * MiB * scale)],
    'zeros': () => [Buffer.alloc(32 * MiB * scale)],
  };
  const pack = (plain, options = {}, format = 'zlib') => ({ data: format === 'gzip' ? zlib.gzipSync(plain, options) : zlib.deflateSync(plain, options), size: plain.length, format: /** @type {'zlib'} */ (format) });
  const wanted = (name) => name.includes(only);
  const all = Object.entries(list).filter(([name]) => wanted(name)).map(([name, make]) => ({ name, streams: [pack(...make())] }));
  if (wanted('small streams')) {
    const either = [executable(), words];
    all.push({ name: 'small streams', streams: Array.from({ length: 5000 }, () => { const from = r.pick(either), at = r(from.length - 1100); return pack(from.subarray(at, at + 40 + r(1000))); }) });
  }
  return all;
}
