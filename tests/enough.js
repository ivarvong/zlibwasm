// How large the decoding tables of $build can get. This is the search of zlib's
// examples/enough.c (Mark Adler): over all complete codes of up to `symbols`
// symbols and 15 bits, the most entries a first level of 2^root and the second
// levels behind it take up, if each second level is as small as it can be.
// Returns that number, and how many codes of each length such a code has.
export function enough(symbols, root, max = 15) {
  // A state is how many symbols are left and how many patterns are free. Which
  // ones can be reached at each length, and by how many codes from which?
  let reach = new Map();
  for (let n = 2; n <= symbols; n++) reach.set(n * 1024 + 2, []);
  for (let len = 1; len <= root; len++) {
    const next = new Map();
    for (const [state, code] of reach) {
      const syms = Math.floor(state / 1024), free = state % 1024;
      for (let use = 0; use < free && use < syms; use++) {
        const to = (syms - use) * 1024 + (free - use) * 2;
        if ((free - use) * 2 <= syms - use && !next.has(to)) next.set(to, [...code, use]);
      }
    }
    reach = next;
  }
  let best = { size: 1 << root, code: /** @type {number[]} */ ([]) };
  const been = new Set();
  /** @param {number} syms @param {number} free @param {number[]} code @param {number} size so far @param {number} room left in the current second level */
  const examine = (syms, free, code, size, room) => {
    const len = code.length + 1, level = 1 << (len - root);
    if (syms === free) { // these complete the code
      while (room < free) { free -= room; room = level; size += room; }
      if (size > best.size) best = { size, code: [...code, syms] };
      return;
    }
    const key = ((syms * 1024 + free) * 16 + len) * 2 ** 24 + size * 512 + room;
    if (been.has(key)) return;
    been.add(key);
    const least = Math.max(0, free * 2 - syms), rest = 2 ** (max - len), most = Math.floor((free * rest - syms) / (rest - 1));
    let use = least;
    while (room < use) { use -= room; room = level; size += room; }
    room -= use;
    for (use = least; use <= most; use++) {
      examine(syms - use, (free - use) * 2, [...code, use], size + (room ? level : 0), room * 2);
      if (room === 0) { room = level; size += room; }
      room--;
    }
  };
  for (const [state, code] of reach) examine(Math.floor(state / 1024), state % 1024, code, 1 << root, 0);
  return best;
}
