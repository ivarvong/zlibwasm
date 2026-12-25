// What must come of a stream, whatever the order in which it is used: a
// machine of steps that happen at once or not at all, for tests/orders.js. The
// events are the caller's. Between two of them any number of the machine's own
// moves may have been made, and when nothing goes on any more there must be
// none left. So a race may have several outcomes, but each must be that of some
// order in which things happened one after the other.
//
// What a WritableStream and a ReadableStream do by themselves is from
// https://streams.spec.whatwg.org, and is here because all promises are compared.

/**
 * What a stream meets on its way, with all chunks written and closed:
 *   ['take']           asks for the next chunk; what it had is used up
 *   ['out', text]      a chunk of output, for one read
 *   ['fail', code]
 *   ['end', result]    the end, when the input has ended as well
 *   ['over', result, rest]  the end; onTrailing gets the rest of the chunk
 */
export function script(inflater, { input, end, ends, options, file, format, sink, chunks }) {
  const ops = [], text = (bytes) => Buffer.from(bytes).toString('latin1');
  const most = options.maxOutput ?? Infinity;
  if (options.expectedSize > most) return [['fail', 'OUTPUT_LIMIT', 'refused']];
  let chunk = new Uint8Array(0), i = 0, member = true, consumed = 0, produced = 0;
  const take = () => { ops.push(['take']); if (i === chunks.length) return false; chunk = chunks[i++]; return true; };
  inflater.start(file ? 'gzip' : format, options);
  for (;;) {
    let state, code;
    if (member) {
      try { state = inflater.step(); } catch (error) { ({ code } = error); }
      if (inflater.output.length) ops.push(['out', text(inflater.output)]);
      if (code) { ops.push(['fail', code]); return ops; }
      if (state === 'more') continue;
      if (state === 'done') {
        consumed += inflater.consumed; produced += inflater.produced;
        if (!file) break;
        member = false;
      }
    }
    if (!member) { // zeros, or another member, or the end
      while (inflater.unread[0] === 0) { inflater.skip(1); consumed++; }
      if (inflater.unread.length) {
        if (inflater.unread[0] !== 0x1f) { ops.push(['fail', 'TRAILING_DATA']); return ops; }
        inflater.start('gzip');
        member = true;
        continue;
      }
    }
    while (!chunk.length) if (!take()) { ops.push(member ? ['fail', 'TRUNCATED'] : ['end', `${consumed}/${produced}`]); return ops; }
    chunk = chunk.subarray(inflater.push(chunk));
  }
  const result = `${consumed}/${produced}`, rest = text(inflater.unread) + text(chunk);
  if (sink) { ops.push(['over', result, rest]); return ops; }
  while (!rest) { if (!take()) { ops.push(['end', result]); return ops; } if (chunk.length) break; }
  ops.push(['fail', 'TRAILING_DATA']);
  return ops;
}

// ---- the state ---------------------------------------------------------------------

/**
 * `p` is what every promise has come to: 'ok', '!error', '=output', 'end'; one that is pending is not there.
 *   run      the stream has neither ended nor failed, so it has its inflater
 *   w, r     the state of the writable and the readable side, `we` and `re` the errors
 *   q, fly   writes that wait, and the one that the stream is at; `taken` when the decoder has it
 *   over     the decoder is done, and what is written goes to onTrailing
 */
export const begin = (world) => {
  const m = { p: {}, run: true, w: 'ok', we: '', q: [], fly: '', taken: '', gone: '', abort: null, r: 'ok', re: '', reads: [], buf: [], pulling: false, wait: false, pc: 0, over: false, sink: null, trail: '', calls: 0, written: 0, asked: 0, readers: 0, writers: 0, used: '' };
  if (world.script[0]?.[2] === 'refused') fail(m, world.script[0][1]);
  return m;
};
const clone = (m) => ({ ...m, p: { ...m.p }, q: [...m.q], reads: [...m.reads], buf: [...m.buf], abort: m.abort && { ...m.abort }, sink: m.sink && { ...m.sink } });
export const key = (m) => JSON.stringify({ ...m, p: Object.keys(m.p).sort().map((id) => id + m.p[id]) });

function fail(m, e) {
  if (!m.run) return;
  m.run = false;
  m.p.result = `!${e}`;
  if (m.r === 'ok') {
    m.r = 'errored'; m.re = e; m.buf = [];
    for (const id of m.reads.splice(0)) m.p[id] = `!${e}`;
    m.p[`reader${m.readers}`] = `!${e}`;
  }
  if (m.w === 'ok') { m.w = 'erroring'; m.we = e; }
  if (!m.over && m.fly && m.fly !== 'close') written(m, `!${e}`);
}
function succeed(m, result) {
  m.run = false;
  m.p.result = result;
  m.r = 'closed';
  for (const id of m.reads.splice(0)) m.p[id] = 'end';
  m.p[`reader${m.readers}`] = 'ok';
}
/** The write that the stream was at has settled. */
function written(m, what) {
  m.p[m.fly] = what;
  m.fly = m.taken = '';
  if (what !== 'ok' && m.w === 'ok') { m.w = 'erroring'; m.we = what.slice(1); }
}

// ---- its own moves -------------------------------------------------------------------

/** Every state that `m` may go to by itself. */
export function moves(world, m) {
  const next = [], move = (fn) => { const n = clone(m); fn(n); next.push(n); };
  // the writable side
  if (m.w === 'ok' && !m.fly && m.q.length) move((n) => {
    n.fly = n.q.shift();
    const data = world.chunks[Number(n.fly.slice(5))];
    if (n.fly === 'close') return;
    const bad = n.fly === 'bad' || n.fly === n.gone;
    if (n.over) n.sink = { rest: bad ? '' : Buffer.from(data).toString('latin1'), busy: false, what: bad ? '!TypeError' : 'ok' }; // the writer's own affair
    else if (bad) n.refused = true;
  });
  if (m.refused && m.run) move((n) => fail(n, 'TypeError')); // a microtask later, in which somebody may give the stream up
  if (m.w === 'erroring' && !m.fly) move((n) => {
    n.w = 'errored';
    for (const id of n.q.splice(0)) n.p[id] = `!${n.we}`;
    if (n.abort) n.p.abort ??= n.abort.late ? `!${n.we}` : 'ok';
  });
  if ((m.w === 'errored' || m.w === 'closed') && !m.p[`writer${m.writers}`]) move((n) => { n.p[`writer${n.writers}`] = n.w === 'closed' ? 'ok' : `!${n.we}`; });
  if (m.fly === 'close' && !m.run) move((n) => {
    const { result } = n.p, ok = result[0] !== '!';
    n.fly = '';
    n.p.close = ok ? 'ok' : result;
    if (n.abort) n.p.abort = n.p.close;
    if (ok) n.w = 'closed'; else if (n.w === 'ok') { n.w = 'erroring'; n.we = result.slice(1); }
  });
  if (m.abort && !m.abort.told) move((n) => { n.abort.told = true; fail(n, n.abort.reason); });
  // onTrailing
  if (m.sink && !m.sink.busy) move((n) => {
    if (!n.sink.rest) { const { what } = n.sink; n.sink = null; return written(n, what); }
    n.trail += n.sink.rest;
    n.sink.rest = '';
    if (n.calls++ !== world.nth || world.sink === 'ok') return undefined;
    if (/^(throws|rejects)$/.test(world.sink)) { n.sink = { rest: '', busy: false, what: '!S' }; return undefined; }
    if (/^(never|late!?)$/.test(world.sink)) { n.sink.busy = true; return undefined; }
    return act(world, n, world.sink);
  });
  // the decoder, which works only when somebody reads
  if (m.run && !m.pulling && !m.over && m.reads.length && !m.buf.length) move((n) => { n.pulling = true; });
  if (m.run && m.pulling && !m.wait && !m.over) {
    const [op, what, rest] = world.script[m.pc], gone = m.gone && m.gone === m.fly;
    if (gone && m.taken) move((n) => fail(n, 'TypeError')); // sooner, if part of the chunk was still to be read
    if (op === 'out') move((n) => { n.pc++; n.pulling = false; if (n.reads.length) n.p[n.reads.shift()] = `=${what}`; else n.buf.push(what); });
    if (op === 'fail') move((n) => fail(n, what));
    if (op === 'end') move((n) => succeed(n, what));
    if (op === 'over') move((n) => { if (gone) return fail(n, 'TypeError'); n.pc++; n.over = true; n.taken = ''; n.sink = { rest, busy: false, what: 'ok' }; return succeed(n, what); });
    if (op === 'take' && m.taken) move((n) => (gone ? fail(n, 'TypeError') : written(n, 'ok')));
    if (op === 'take' && !m.taken && m.fly) move((n) => { if (gone) return fail(n, 'TypeError'); n.pc++; if (n.fly !== 'close') n.taken = n.fly; return undefined; });
  }
  // a writer and a reader that wait for themselves
  if (/w/.test(m.used) && m.p[`write${m.written - 1}`] === 'ok' && !/C/.test(m.used)) move((n) => write(world, n));
  if (/r/.test(m.used) && m.p[`read${m.asked - 1}`]?.[0] === '=') move(read);
  return next;
}

// ---- what the caller does -----------------------------------------------------------------

function write(world, m, id = m.written < world.chunks.length ? `write${m.written++}` : 'close') {
  if (id === 'close') m.used += 'C';
  if (m.w === 'errored' && id === 'close') m.p[id] = '!TypeError';
  else if (m.w === 'closed' || m.q.includes('close') || m.fly === 'close') m.p[id] = '!TypeError';
  else if (m.w === 'errored' || (m.w === 'erroring' && id !== 'close')) m.p[id] = `!${m.we}`;
  else m.q.push(id);
}
function read(m) {
  const id = `read${m.asked++}`;
  if (m.r === 'closed') m.p[id] = 'end';
  else if (m.r === 'errored') m.p[id] = `!${m.re}`;
  else if (m.buf.length) m.p[id] = `=${m.buf.shift()}`;
  else m.reads.push(id);
}

/** Changes `m` as the event does. The model of Life.act in tests/orders.js, which has the letters. */
function act(world, m, event) {
  const all = m.written === world.chunks.length, has = (used) => m.used.includes(used);
  const once = (kind, fn) => { if (!has(kind)) { m.used += kind; fn(); } };
  switch (event) {
    case 'W': if (!all && !has('w')) write(world, m); break;
    case 'C': if (all && !has('w') && !has('C')) write(world, m); break;
    case 'w': if (!has('C')) once('w', () => write(world, m)); break;
    case 'B': if (!has('w') && !has('C')) once('B', () => write(world, m, 'bad')); break;
    case 'A': case 'a': once('A', () => {
      if (m.w === 'closed' || m.w === 'errored') { m.p.abort = 'ok'; return; }
      const late = m.w === 'erroring', reason = event === 'A' ? 'A' : 'undefined';
      m.abort = { late, told: false, reason: event === 'A' ? 'A' : 'AbortError' };
      if (!late) { m.w = 'erroring'; m.we = reason; }
    }); break;
    case 'X': case 'x': once('X', () => {
      if (m.r === 'errored') { m.p.cancel = `!${m.re}`; return; }
      m.p.cancel = 'ok';
      if (m.r === 'closed') return;
      m.r = 'closed'; m.buf = [];
      for (const id of m.reads.splice(0)) m.p[id] = 'end';
      m.p[`reader${m.readers}`] = 'ok';
      fail(m, event === 'X' ? 'X' : 'AbortError');
    }); break;
    case 'R': if (!has('r')) read(m); break;
    case 'r': once('r', () => read(m)); break;
    case 'U': if (!has('r')) once('U', () => {
      for (const id of m.reads.splice(0)) m.p[id] = '!TypeError';
      m.p[`reader${m.readers++}`] ??= '!TypeError';
      if (m.r !== 'ok') m.p[`reader${m.readers}`] = m.r === 'closed' ? 'ok' : `!${m.re}`;
    }); break;
    case 'V': if (!has('w')) once('V', () => { m.p[`writer${m.writers++}`] ??= '!TypeError'; }); break;
    case 'D': once('D', () => { const last = world.chunks.slice(0, m.written).findLastIndex((c) => c.length); if (!m.p[`write${last}`]) m.gone = `write${last}`; }); break;
    case 'T': if (m.sink?.busy) { m.sink.busy = false; if (world.sink === 'late!') m.sink = { rest: '', busy: false, what: '!S' }; } break;
    case 'L': m.wait = false; break;
    default: // 'O' is not about this stream
  }
}

// ---- all that may come of it ---------------------------------------------------------------

/** `states` and all that they lead to by themselves, as a map from `key`. */
function closure(world, states) {
  const all = new Map(states.map((m) => [key(m), m]));
  for (const m of all.values()) for (const n of steps(world, m)) { const k = key(n); if (!all.has(k)) all.set(k, n); }
  return all;
}
/** With turns, the decoder may at any time ask for one: how often it should is not for here. */
const steps = (world, m) => (world.turns && m.run && m.pulling && !m.wait && !m.over ? [...moves(world, m), { ...clone(m), wait: true }] : moves(world, m));

/**
 * The states in which `events` may leave the stream when nothing goes on any more.
 * `before[i]` is what was seen to have settled when the i-th event came: then it had.
 */
export function outcomes(world, states, events, before) {
  let all = closure(world, states);
  events.forEach((event, i) => {
    const seen = Object.entries(before[i]);
    all = closure(world, [...all.values()].filter((m) => seen.every(([id, what]) => m.p[id] === what)).map((m) => { const n = clone(m); if (event) act(world, n, event); return n; }));
  });
  return [...all.values()].filter((m) => !moves(world, m).length);
}
