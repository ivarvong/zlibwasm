// RFC 1950, 1951 and 1952 as a decoder that is slow and obvious on purpose: one bit at a time, no lookup tables, written from the RFCs without
// looking at the library or at zlib's source. It is what the library is compared with, so when the two differ, read the RFC before you change this.
//
// decode(format, input) gives { kind, output, ... } with format 'raw', 'zlib' or 'gzip':
//   done       consumed: how many bytes of the input belong to the stream
//   truncated  the bits read so far are fine and more are needed
//   corrupt    why; at: the bit after which no continuation can help; by: the bit up to which zlib reads before it says so, which is the end of
//              the field. When the input ends between the two, zlib still asks for more: asZlib(result, input) is the kind that it would give.
// output is what the stream has said so far, whatever the kind.
//
// Where the RFCs leave something open, or are stricter than what everyone does, this follows zlib. Each such place is marked "Choice".

const lengthBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const lengthExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distanceBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const distanceExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const codeLengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

let fixedCodes;

class Stop {
  constructor(kind, why, at, by) { Object.assign(this, { kind, why, at, by }); }
}

export function decode(format, input, { dictionary = null } = {}) {
  const output = [];
  let pos = 0; // in bits

  const corrupt = (why, by = pos) => { throw new Stop('corrupt', why, pos, by); };
  const bit = () => {
    if (pos === input.length * 8) throw new Stop('truncated');
    const b = (input[pos >> 3] >> (pos & 7)) & 1;
    pos++;
    return b;
  };
  const bits = (n) => {
    let value = 0;
    for (let i = 0; i < n; i++) value += bit() * 2 ** i;
    return value;
  };
  // Bytes that can have one value only: hopeless at the first wrong bit.
  const expect = (value, n, why) => {
    const end = pos + n;
    for (let i = 0; i < n; i++) if (bit() !== Math.floor(value / 2 ** i) % 2) corrupt(why, end);
  };

  // RFC 1951, 3.2.2: codes of one length are consecutive numbers in the order of their symbols, and shorter ones come first.
  const makeCode = (lengths, name, { mayBeEmpty = false, mayBeSingle = false }) => {
    const symbols = [], first = [];
    let next = 0, left = 1; // left: how many codes of this length are still free
    for (let length = 1; length <= 15; length++) {
      next *= 2;
      left *= 2;
      symbols[length] = [];
      first[length] = next;
      for (let symbol = 0; symbol < lengths.length; symbol++) if (lengths[symbol] === length) symbols[length].push(symbol);
      next += symbols[length].length;
      left -= symbols[length].length;
      if (left < 0) corrupt(`${name}: too many codes`);
    }
    const longest = Math.max(0, ...lengths);
    // Choice: a code that leaves bit patterns unused is refused, except where the RFC speaks of one distance code of one bit, or none at all.
    // zlib allows the single one-bit code for literals and lengths too (it can only be the end of the block), but not for the code length code.
    if (left > 0 && !(longest === 0 && mayBeEmpty) && !(longest === 1 && mayBeSingle)) corrupt(`${name}: too few codes`);
    return { symbols, first, longest };
  };
  const symbolOf = (code) => {
    let value = 0;
    for (let length = 1; ; length++) {
      value = value * 2 + bit(); // codes are the one thing packed from their most significant bit
      const index = value - (code.first[length] ?? 0);
      if (length <= code.longest && index < code.symbols[length].length) return code.symbols[length][index];
      if (length >= code.longest) corrupt('unused code');
    }
  };

  const copies = (literals, distances) => {
    for (;;) {
      const symbol = symbolOf(literals);
      if (symbol < 256) { output.push(symbol); continue; }
      if (symbol === 256) return;
      if (symbol > 285) corrupt('length symbol 286 or 287');
      // Choice: 284 with all its extra bits set says 258, which the RFC gives to 285 alone ("227-257"). Everyone takes it.
      const length = lengthBase[symbol - 257] + bits(lengthExtra[symbol - 257]);
      const d = symbolOf(distances);
      if (d > 29) corrupt('distance symbol 30 or 31');
      const history = output.length + (dictionary?.length ?? 0);
      if (distanceBase[d] > history) corrupt('distance too far back', pos + distanceExtra[d]);
      // Choice: the window that a zlib header declares isn't held against a larger distance.
      const distance = distanceBase[d] + bits(distanceExtra[d]);
      if (distance > history) corrupt('distance too far back');
      for (let i = 0; i < length; i++) {
        const from = output.length - distance;
        output.push(from < 0 ? dictionary[dictionary.length + from] : output[from]);
      }
    }
  };

  const stored = () => {
    while (pos % 8 !== 0) bit(); // Choice: these bits may be anything
    const length = bits(16);
    expect(65535 - length, 16, 'stored length and its complement');
    for (let i = 0; i < length; i++) output.push(bits(8));
  };

  const fixed = () => {
    const lengths = [];
    for (let symbol = 0; symbol < 288; symbol++) lengths.push(symbol < 144 ? 8 : symbol < 256 ? 9 : symbol < 280 ? 7 : 8);
    fixedCodes ??= [makeCode(lengths, 'fixed', {}), makeCode(new Array(32).fill(5), 'fixed', {})];
    copies(...fixedCodes);
  };

  const dynamic = () => {
    const start = pos;
    // Choice: 287 and 288 literal/length codes or 31 and 32 distance codes are refused, even when the extra ones have length 0.
    const literalCount = bits(5) + 257;
    if (literalCount > 286) corrupt('more than 286 literal/length codes', start + 14);
    const distanceCount = bits(5) + 1;
    if (distanceCount > 30) corrupt('more than 30 distance codes', start + 14);
    const codeLengthCount = bits(4) + 4;
    const codeLengths = new Array(19).fill(0);
    for (let i = 0; i < codeLengthCount; i++) codeLengths[codeLengthOrder[i]] = bits(3);
    const lengths = []; // one sequence: a repeat may run from the literal/length codes into the distance codes
    const total = literalCount + distanceCount;
    // Choice: with no code at all zlib takes every bit for a length of 0, and refuses the result.
    if (codeLengths.every((length) => length === 0)) corrupt('code length code: empty', pos + total);
    const codeLengthCode = makeCode(codeLengths, 'code length code', {});
    while (lengths.length < total) {
      const symbol = symbolOf(codeLengthCode);
      if (symbol < 16) { lengths.push(symbol); continue; }
      const [least, extra] = { 16: [3, 2], 17: [3, 3], 18: [11, 7] }[symbol];
      if (symbol === 16 && lengths.length === 0) corrupt('repeat of nothing', pos + extra);
      if (lengths.length + least > total) corrupt('repeat past the end', pos + extra);
      const times = least + bits(extra);
      if (lengths.length + times > total) corrupt('repeat past the end');
      const value = symbol === 16 ? lengths.at(-1) : 0;
      for (let i = 0; i < times; i++) lengths.push(value);
    }
    if (lengths[256] === 0) corrupt('no code for the end of the block'); // Choice: refused at once, though the RFC doesn't say so
    const literals = makeCode(lengths.slice(0, literalCount), 'literal/length code', { mayBeSingle: true });
    copies(literals, makeCode(lengths.slice(literalCount), 'distance code', { mayBeSingle: true, mayBeEmpty: true }));
  };

  const deflate = () => {
    for (let last = 0; last === 0;) {
      last = bit();
      const type = bits(2);
      if (type === 3) corrupt('block type 3');
      [stored, fixed, dynamic][type]();
    }
    while (pos % 8 !== 0) bit(); // Choice: whatever is left of the last byte belongs to the stream and may be anything
  };

  const zlib = () => {
    const method = bits(4);
    if (method !== 8) corrupt('compression method', 16);
    const window = bits(4);
    if (window > 7) corrupt('window over 32 KiB', 16);
    const flags = bits(8);
    if (((window * 16 + method) * 256 + flags) % 31 !== 0) corrupt('header check');
    if (flags & 32) {
      let id = 0;
      for (let i = 0; i < 4; i++) id = id * 256 + bits(8);
      if (!dictionary) corrupt('needs a dictionary');
      if (id !== adler32(dictionary)) corrupt('another dictionary');
    } else dictionary = null; // Choice: a dictionary that the stream doesn't ask for stays unused
    deflate();
    const sum = adler32(output);
    const end = pos + 32;
    for (let i = 3; i >= 0; i--) if (bits(8) !== Math.floor(sum / 256 ** i) % 256) corrupt('Adler-32', end);
  };

  const gzip = () => {
    expect(0x8b1f, 16, 'gzip magic');
    if (bits(8) !== 8) corrupt('compression method', 32);
    const flags = bits(8);
    if (flags > 31) corrupt('reserved flags');
    bits(32); // time
    bits(16); // extra flags, operating system: Choice: may be anything
    if (flags & 4) for (let left = bits(16); left > 0; left--) bits(8);
    if (flags & 8) while (bits(8) !== 0);
    if (flags & 16) while (bits(8) !== 0);
    // Choice: FTEXT means nothing, and FHCRC is held to be the low half of the CRC-32 of the header, as the RFC says.
    if (flags & 2) expect(crc32(input.subarray(0, pos / 8)) % 65536, 16, 'header CRC');
    dictionary = null;
    deflate();
    expect(crc32(output), 32, 'CRC-32');
    expect(output.length % 2 ** 32, 32, 'length');
    // Choice: the end of the first member is the end; whatever follows isn't looked at.
  };

  try {
    ({ raw: deflate, zlib, gzip })[format]();
    return { kind: 'done', output: Uint8Array.from(output), consumed: pos / 8 };
  } catch (stop) {
    if (!(stop instanceof Stop)) throw stop;
    return { ...stop, output: Uint8Array.from(output) };
  }
}

export const asZlib = (result, input) => (result.kind === 'corrupt' && result.by > input.length * 8 ? 'truncated' : result.kind);

// RFC 1950, section 9, with the sums reduced at every byte.
export function adler32(bytes) {
  let a = 1, b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return b * 65536 + a;
}

// RFC 1952, section 8, one bit at a time.
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
