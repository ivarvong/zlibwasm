// Every order in which a stream can be used, up to a bound: what tests/lives.js
// tries by luck, this tries one by one. What must come of each is in tests/orders-model.js.
//   node tests/orders.js [--family=cuts,bursts]          every family of FAMILIES below, or these
//   node tests/orders.js --world=NAME [--events=WCwRrXA --burst=2 --odd=2 --turn=1 --revisit=1]
//   node tests/orders.js --world=NAME --play='W|r..X'    replays one order and says what came of it
//   node tests/orders.js --planted [--limit=60]         tests the test: plants the bugs of tests/planted.js
//
// An order is a string of events and pauses:
//   W C  write the next chunk; close, after the last      w  write them all and close, each when the one before has settled
//   R r  read once; read on until the end                 X x  cancel, with and without a reason     A a  abort, likewise
//   B    write something that is no chunk                 D  detach the last chunk, while it is being written
//   U V  release the lock of the reader, the writer, and take another
//   O    somebody else uses the same inflaters
//   T    what onTrailing returned settles                 L  the turn that the stream has asked for comes
//   .    a microtask                                      |  the event loop turns, so everything that can happen has happened
//   !    until somebody hears of something: what follows runs inside that very `then`
// In a world with two streams, 2 stands before what is done to the second.
//
// The events between two | are a burst. Every order is tried of any number of
// bursts of at most `burst` events, with every pause between the events of a
// burst (but after a ! at most `dots` microtasks), and at most `odd` events
// that no ordinary caller causes. What makes that finite, and leaves nothing
// out within the bound:
// - After a | nothing goes on by itself. Two orders that lead to the same state
//   there have the same future, so only the first goes on (or the first --revisit).
//   The state is the model's, and what the stream has asked of its inflater.
// - Once both sides are over, the platform calls the library no more.
// - A pause longer than the last thing that anybody noticed, plus SLACK, is a |.
// - Code that is not the library's runs at the start of a task, inside a `then` of
//   something that the library or the platform has settled, or some microtasks after
//   either. That is `|`, `!` and `.`, so there are no other moments between two microtasks.
import zlib from 'node:zlib';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { begin, key, outcomes, script } from './orders-model.js';
import { PLANTED } from './planted.js';

/** After the last thing that anybody notices the platforms go on for so many microtasks, at most (counted with v8.promiseHooks). */
const SLACK = 4;
const latin = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1');

// ---- the library, made small ---------------------------------------------------

let loaded = 0;

/**
 * lib/zlibwasm.js with steps of at most `make` bytes and `room` bytes for input, so that
 * a few bytes take several steps, and with a turn of the event loop after `turn` of them
 * (1/16 is every one: a step that only wants input counts for no less).
 * Each inflater goes out on a lease, which notices whoever uses it after giving it back.
 */
export async function load({ edit = (text) => text, make = 2, room = 4, turn = Infinity } = {}) {
  const swap = (text, from, to) => { assert.equal(text.split(from).length, 2, `lib/zlibwasm.js no longer has just one ${from}`); return text.replace(from, () => to); };
  let text = edit(fs.readFileSync(fileURLToPath(new URL('../lib/zlibwasm.js', import.meta.url)), 'utf8'));
  text = swap(text, '?? new Inflater();', '?? new Inflater(hooks.small()), life);');
  text = swap(text, 'const acquire = () => ', 'const acquire = (life = hooks.life()) => hooks.lease(');
  text = swap(text, 'const begin = () => {\n    inflater = acquire();', 'const life = hooks.life(), begin = () => {\n    inflater = acquire(life);');
  text = swap(text, 'const release = (inflater) => {', 'const release = (leased) => { const inflater = hooks.back(leased);');
  text = swap(text, 'const { performance, queueMicrotask } = /** @type {any} */ (globalThis);', 'const performance = undefined;'); // what comes of an order must not hang on the clock
  const lib = await import(`data:text/javascript;base64,${Buffer.from(`${text}\nexport const hooks = {}; // number ${++loaded}, or it would be the same module as before`).toString('base64')}`);
  const module = new WebAssembly.Module(fs.readFileSync(fileURLToPath(new URL('../lib/inflate.wasm', import.meta.url)))), leases = new WeakMap();
  const small = () => { const { exports } = new WebAssembly.Instance(module); return { ...exports, step: (n) => exports.step(Math.min(n, make)), begin: () => Math.min(exports.begin(), room) }; };
  const share = { left: 0, free: () => share.left > 0, wait(step) { Life.current.later.push(() => { rest(); step(); }); Life.current.notice(); } }, rest = () => { share.left = turn * 65536; };
  lib.provide(() => module, [share, share]);
  Object.assign(lib.hooks, {
    share,
    rest,
    small,
    life: () => Life.current,
    lease(inflater, life) {
      const lease = { inflater, life, out: true, steps: 0, pushed: 0 };
      if (inflater === leases.last?.inflater && leases.last.out) lease.life.fault('gets an inflater that another stream has');
      leases.last = lease;
      const leased = new Proxy(inflater, { get(_, key) {
        if (!lease.out) lease.life.fault(`uses .${String(key)} of an inflater that it has given back`);
        if (key === 'step') { lease.steps++; lease.life.notice(); }
        const value = inflater[key];
        return typeof value === 'function' ? (...args) => { const got = value.apply(inflater, args); if (key === 'push') lease.pushed += got; return got; } : value;
      } });
      leases.set(leased, lease);
      lease.life.leases.push(lease);
      return leased;
    },
    back(leased) {
      const lease = leases.get(leased);
      if (!lease?.out) (lease?.life ?? Life.current).fault('gives an inflater back twice');
      lease.out = false;
      return lease.inflater;
    },
  });
  return Object.assign(Object.create(null), lib, { fresh: () => new lib.Inflater(small()), turns: turn !== Infinity });
}

// ---- worlds: what is written, in which pieces, and who takes what follows ------------

const raw = (text) => zlib.deflateRawSync(text), stored = (text, last = 1) => Buffer.concat([Buffer.from([last, text.length, 0, 255 - text.length, 255]), Buffer.from(text)]);
const wrong = Buffer.from(zlib.deflateSync('ab')), one = zlib.gzipSync('a'), two = zlib.gzipSync('bc');
wrong[wrong.length - 1] ^= 1;
export const CASES = {
  empty: { data: raw('') }, // two bytes
  fixed: { data: raw('abc') },
  stored: { data: Buffer.concat([stored('a', 0), stored('bcd')]) },
  short: { data: raw('abc').subarray(0, -1) },
  nothing: { data: Buffer.alloc(0) }, // an empty chunk
  none: { data: Buffer.alloc(0), chunks: [] }, // not even that
  corrupt: { data: Buffer.concat([stored('a', 0), Buffer.from([7])]) },
  zlib: { data: zlib.deflateSync('ab'), format: 'zlib' },
  sum: { data: wrong, format: 'zlib' },
  limit: { data: raw('abc'), options: { maxOutput: 2 } },
  larger: { data: raw('abc'), options: { expectedSize: 2 } },
  smaller: { data: raw('abc'), options: { expectedSize: 4 } },
  refused: { data: raw('abc'), options: { expectedSize: 4, maxOutput: 2 } },
  members: { data: Buffer.concat([one, two]), file: true, ends: [one.length] },
  padded: { data: Buffer.concat([one, Buffer.alloc(6)]), file: true, ends: [one.length] },
  junk: { data: Buffer.concat([one, Buffer.from('\0!')]), file: true, ends: [one.length] },
};

/** The same bytes in `n` pieces, cut in every way or only at `places`; pieces may be empty. */
export function cuts(length, n, places = Array.from({ length: length + 1 }, (_, i) => i)) {
  if (n === 1) return [[]];
  return places.flatMap((at) => cuts(length, n - 1, places.filter((p) => p >= at)).map((rest) => [at, ...rest]));
}

/** A world has a name that says all about it: case+bytes that follow/cuts/what onTrailing does and at which call. */
export function world(name) {
  const [, kind, after, at, sink, nth] = /^(\w+)(?:\+(\d+))?(?:\/([\d,]*))?(?:\/([\w!]+?)(?:@(\d))?)?$/.exec(name), { data, options = {}, file = false, format = 'raw', ends = [], chunks } = CASES[kind];
  const input = Buffer.concat([data, Buffer.from('yz!?'.slice(0, Number(after ?? 0)))]), where = at ? at.split(',').map(Number) : [];
  return { name, input, end: data.length, ends, options, file, format, sink, nth: Number(nth ?? 0), chunks: chunks ?? [0, ...where].map((from, i) => input.subarray(from, where[i] ?? input.length)) };
}

// ---- a stream in use --------------------------------------------------------------

const given = { A: new Error('A'), X: new Error('X'), S: new Error('S') };
const called = (e) => (e === undefined ? 'undefined' : Object.keys(given).find((k) => given[k] === e) ?? (e instanceof TypeError ? 'TypeError' : typeof e?.code === 'string' ? e.code : e?.name ?? String(e)));
const BAD = 'no chunk';

export class Life {
  /** the last one made: it gets the next inflater, and, where there are turns, it is the only one @type {Life} */ static current;
  seen = {}; later = []; leases = []; faults = []; trail = ''; written = 0; reads = 0; readers = 0; writers = 0; calls = 0; chunks = []; used = {}; noticed = 0;

  constructor(lib, world) {
    Life.current = this;
    this.world = world;
    this.lib = lib;
    const { options, format, sink } = world;
    this.stream = world.file ? lib.gunzipStream(options) : lib.inflateStream(format, sink ? { ...options, onTrailing: (bytes) => this.trailing(bytes) } : options);
    this.track('result', this.stream.result, ({ consumed, produced }) => { if (this.lease.out) this.fault('settles before it gives the inflater back'); return `${consumed}/${produced}`; });
    this.lock('writer');
    this.lock('reader');
  }
  /** The inflater that it has, or had. The first is taken only to look at the arguments. */
  get lease() { return this.leases.at(-1); }
  /** Has it neither ended nor failed? If it has, it must have no inflater. */
  get running() { return this.lease.out || !this.seen.result; }
  fault(what) { this.faults.push(what); }
  notice() { this.noticed++; }
  track(id, promise, show = () => 'ok') {
    const hear = (what) => { this.seen[id] = what; this.notice(); this.heard?.(id); };
    promise.then((value) => hear(show(value)), (error) => hear(`!${called(error)}`));
    return promise;
  }
  lock(side) {
    const n = this[`${side}s`]++;
    this[side] = side === 'reader' ? this.stream.readable.getReader() : this.stream.writable.getWriter();
    this.track(`${side}${n}`, this[side].closed);
  }

  trailing(bytes) {
    if (this.busy) this.fault('calls onTrailing while it is at work');
    if (this.failed) this.fault('calls onTrailing after it has failed');
    if (!(bytes.constructor === Uint8Array && bytes.length && bytes.buffer.byteLength === bytes.length)) this.fault('trailing bytes are not a buffer of their own');
    if (this.chunks.some(([, chunk]) => chunk.buffer === bytes.buffer)) this.fault('trailing bytes are the chunk of the writer');
    this.trail += latin(bytes);
    this.notice();
    const { sink, nth } = this.world;
    if (this.calls++ !== nth) return undefined;
    if (sink === 'throws') { this.failed = true; throw given.S; }
    if (sink === 'rejects') { this.failed = true; return Promise.reject(given.S); }
    if (sink === 'never' || sink.startsWith('late')) { this.busy = true; return new Promise((resolve, reject) => { this.settle = () => { this.busy = false; this.failed = sink === 'late!'; if (this.failed) reject(given.S); else resolve(undefined); }; }); }
    if (sink !== 'ok') this.act(sink);
    return undefined;
  }

  read() {
    const id = `read${this.reads++}`;
    return this.track(id, this.reader.read(), ({ value, done }) => {
      if (done) return 'end';
      if (!(value.constructor === Uint8Array && value.length && value.buffer.byteLength === value.length)) this.fault('output is not a buffer of its own');
      return `=${latin(value)}`;
    });
  }
  write() {
    if (this.written === this.world.chunks.length) return this.track('close', this.writer.close());
    const chunk = Uint8Array.from(this.world.chunks[this.written]), id = `write${this.written++}`;
    this.chunks.push([id, chunk]);
    return this.track(id, this.writer.write(chunk));
  }

  /** Does something, unless it makes no sense now: then false. */
  act(event) {
    const { used, writer, reader, world } = this, all = this.written === world.chunks.length;
    const once = (kind, fn) => { if (used[kind]) return false; used[kind] = true; return fn(); };
    switch (event) {
      case 'W': return !all && !used.w && this.write();
      case 'C': return all && !used.w && once('C', () => this.write());
      case 'w': return !used.C && once('w', () => { const next = () => { const last = this.written === world.chunks.length; this.write().then(() => { if (!last) next(); }, () => {}); }; next(); });
      case 'B': return !used.w && !used.C && once('B', () => this.track('bad', writer.write(BAD)));
      case 'A': case 'a': return once('A', () => this.track('abort', event === 'A' ? writer.abort(given.A) : writer.abort()));
      case 'X': case 'x': return once('X', () => this.track('cancel', event === 'X' ? reader.cancel(given.X) : reader.cancel()));
      case 'R': return !used.r && this.read();
      case 'r': return once('r', () => { const next = () => { this.read().then(({ done }) => { if (!done) next(); }, () => {}); }; next(); });
      case 'U': return !used.r && once('U', () => { reader.releaseLock(); this.lock('reader'); });
      case 'V': return !used.w && once('V', () => { writer.releaseLock(); this.lock('writer'); });
      case 'D': { const [id, chunk] = this.chunks.findLast(([, c]) => c.length) ?? []; return !!chunk && !this.seen[id] && once('D', () => { chunk.buffer.transfer(); }); }
      case 'O': return once('O', () => { if (latin(this.lib.inflateSync(raw('other'), 'raw').output) !== 'other') this.fault('inflateSync is wrong'); });
      case 'T': { const { settle } = this; if (!settle || world.sink === 'never') return false; this.settle = undefined; return settle(); }
      case 'L': { const fn = this.later.shift(); return fn ? fn() : false; }
      default: throw new Error(`no such event: ${event}`);
    }
  }
  /** All that can be known of it from outside, and whether it still goes on. */
  get state() { return describe(this.seen, this.trail, !!this.busy, this.later.length > 0, this.running); }
}
const describe = (outcomes, trail, busy, later, running) => `${Object.keys(outcomes).sort().map((id) => `${id}:${outcomes[id]}`).join(' ')} (${trail})${busy ? ' onTrailing is at work' : ''}${later ? ' waits for a turn' : ''}${running ? ' goes on' : ''}`;

// ---- driving it ----------------------------------------------------------------------

/** What an ordinary user of a stream does not do. */
const ODD = /[XxAaBDUVO]/;
const EVENT = /2?[A-Za-z]|[.!|]/g;

/**
 * Plays one order. Resolves to { lives, before, last }: what each event found settled when
 * it came, and, if `clock`, after how many microtasks from the last event anybody
 * noticed anything for the last time, and after how many somebody `heard` something.
 * Resolves to undefined if an event made no sense when its turn came.
 */
export function play(lib, worlds, order, clock = false) {
  return new Promise((resolve, reject) => {
    lib.hooks.rest();
    const lives = worlds.map((w) => new Life(lib, w)), tokens = order.match(EVENT) ?? [], before = [];
    let last = 0, armed;
    const heard = [];
    const over = () => resolve({ lives, before, last, heard }), senseless = () => { tidy(lives).then(() => resolve(undefined)); };
    const settle = () => {
      if (!clock) return setImmediate(over);
      const count = () => lives.reduce((sum, life) => sum + life.noticed, 0);
      let tick = 0, had = count();
      for (const life of lives) life.heard = () => { heard.push(tick); };
      const more = () => { tick++; const now = count(); if (now !== had) [last, had] = [tick, now]; if (tick < CHAIN) queueMicrotask(more); else setImmediate(over); };
      return queueMicrotask(more);
    };
    const run = (i) => {
      try {
        for (; i < tokens.length; i++) {
          const token = tokens[i], on = () => run(i + 1);
          if (token === '.') return queueMicrotask(on);
          if (token === '|') return setImmediate(on);
          if (token === '!') {
            const wait = armed = {};
            for (const life of lives) life.heard = () => { for (const l of lives) l.heard = undefined; armed = undefined; on(); };
            return setImmediate(() => { if (armed === wait) senseless(); });
          }
          const life = lives[token.length - 1];
          before.push(lives.map((l) => ({ ...l.seen })));
          if (life.act(token.at(-1)) === false) return senseless();
        }
        settle();
      } catch (error) { reject(error); }
      return undefined;
    };
    run(0);
  });
}
/** Ends what still runs, so that nothing of it falls into the next life. */
async function tidy(lives) {
  const left = lives.filter((life) => life.running);
  if (!left.length) return;
  for (const life of left) { life.world = { ...life.world, sink: 'ok' }; life.heard = undefined; life.reader.cancel().catch(() => {}); }
  await new Promise((resolve) => setImmediate(resolve));
}
/** No chain of microtasks is as long as this: `clock` looks no further. */
const CHAIN = 60;

// ---- every order ------------------------------------------------------------------------

/** May this event come after this order? What the text can't tell, `act` refuses. */
function sensible(world, order, event) {
  const n = (letters) => order.replace(/[^A-Za-z]/g, '').split('').filter((c) => letters.includes(c)).length;
  switch (event) {
    case 'W': return !n('w') && n('W') < world.chunks.length;
    case 'C': return !n('wC') && n('W') === world.chunks.length;
    case 'R': return !n('r') && n('R') < world.reads;
    case 'w': case 'B': return !n('wBC'.replace(event === 'w' ? 'B' : '', ''));
    case 'V': return !n('wV');
    case 'U': return !n('rU');
    case 'D': return !n('D') && n('Ww') > 0;
    case 'T': return !n('T') && !!world.sink?.startsWith('late');
    case 'L': return order.endsWith('|');
    default: return !n(event.toLowerCase() + event.toUpperCase());
  }
}
/** What was done to one of the streams, of an order for two. */
const share = (order, i) => (order.match(EVENT) ?? []).filter((t) => t.length === i + 1 || !/\w/.test(t)).map((t) => t.at(-1)).join('');

/** Is each stream as the model says? If so, returns the states of the model that it may be in. `known` is what has been asked before. */
const check = (worlds, played, states, events, known) => played.lives.map((life, i) => {
  if (life.faults.length) throw new Error(life.faults.join(', and '));
  const own = events.map((e) => (e.length === i + 1 ? e.at(-1) : '')), before = played.before.slice(-events.length || Infinity).map((b) => b[i]), what = JSON.stringify([i, own, before]);
  let all = known.get(what);
  if (!all) known.set(what, all = Map.groupBy(outcomes(worlds[i], states[i], own, before), (m) => describe(m.p, m.trail, !!m.sink?.busy, m.wait, m.run)));
  const fit = all.get(life.state);
  if (!fit) throw new Error(`it is\n    ${life.state}\n  and may be\n    ${[...all.keys()].join('\n    ')}`);
  return fit.map((m) => [m, key(m)]).sort(([, a], [, b]) => (a < b ? -1 : 1));
});

/** One world and all orders in it. Throws at the first that is wrong; resolves to how many there were. */
export async function explore(lib, names, { events = 'WCwRrXA', burst = 2, revisit = 1, odd = 2, dots = Infinity, on, wrong } = {}) {
  const worlds = names.split(' ').map((name) => { const w = world(name); w.turns = lib.turns; w.script = script(lib.fresh(), w); w.reads = w.script.filter(([op]) => op === 'out').length + 2; return w; });
  const letters = worlds.flatMap((_, i) => [...events, ...(lib.turns ? 'L' : ''), ...(worlds[i].sink?.startsWith('late') ? 'T' : '')].map((e) => (i ? '2' : '') + e));
  const visits = new Map(), todo = [], count = { orders: 0, states: 0, longest: 0 };
  const faults = [], unhandled = (error) => faults.push(`nobody can handle a rejection: ${called(error)}`);
  process.on('unhandledRejection', unhandled);
  /** Plays, compares, and tidies up. @returns what `play` gives */
  const one = async (order, states, events, clock, known) => {
    const played = await play(lib, worlds, order, clock);
    if (!played) return undefined;
    count.orders++;
    try {
      if (faults.length) throw new Error(faults.join(', and '));
      played.states = check(worlds, played, states, events, known);
    } catch (error) { error.message = `--world='${names}' --play='${order}': ${error.message}`; if (!wrong) throw error; faults.length = 0; wrong(order, error); return played; }
    on?.(order, played);
    const at = played.states.map((all, i) => `${all.map(([, k]) => k).join()} ${played.lives[i].leases.length} ${played.lives[i].lease.steps} ${played.lives[i].lease.pushed}`).join(' ') + (lib.turns ? ` ${lib.hooks.share.left}` : ''), n = visits.get(at) ?? 0;
    visits.set(at, n + 1);
    const dead = played.states.every((all) => all.every(([m]) => !m.run && !m.fly && !m.wait && m.w !== 'ok')); // the platform calls the library no more
    if (n < revisit && !dead) { if (!n) count.states++; todo.push({ order: `${order}|`, states: played.states.map((all) => all.map(([m]) => m)) }); }
    count.longest = Math.max(count.longest, played.last);
    assert(played.last + SLACK < CHAIN, 'there are longer chains of microtasks than CHAIN');
    await tidy(played.lives);
    return played;
  };
  const next = async (order, states, known = new Map(), done = [], last = 0, heard = []) => {
    const pauses = [''];
    if (done.length) {
      for (let n = 1; n <= last + SLACK; n++) pauses.push('.'.repeat(n));
      heard.forEach((tick, i) => { for (let n = 0; n <= Math.min(dots, last + SLACK - tick); n++) pauses.push('!'.repeat(i + 1) + '.'.repeat(n)); });
    }
    for (const event of letters) {
      if (!worlds.some((w, i) => event.length === i + 1 && sensible(w, share(order, i), event.at(-1)))) continue;
      if (ODD.test(event) && order.split(ODD).length > odd) continue;
      for (const pause of event.at(-1) === 'L' ? [''] : pauses) {
        const played = await one(order + pause + event, states, [...done, event], done.length + 1 < burst, known);
        if (played && done.length + 1 < burst) await next(order + pause + event, states, known, [...done, event], played.last, played.heard);
      }
    }
  };
  try {
    const first = worlds.map((w) => [begin(w)]);
    await one('', first, [], false, new Map());
    await next('', first); // before the platform's own streams have started
    for (const { order, states } of todo) await next(order, states);
  } finally { process.off('unhandledRejection', unhandled); }
  return count;
}

// ---- which orders in which worlds ----------------------------------------------------------

const MAIN = 'WCwRrXA', ALL = 'WCwRrXxAaBUVD', SINKS = ['ok', 'throws', 'rejects', 'never', 'late', 'late!', ...'WCwRrXxAaBUVO'];
const every = (kind, after, pieces, places) => pieces.flatMap((n) => cuts(CASES[kind].data.length + after, n, places)).map((at) => `${kind}${after ? `+${after}` : ''}/${at.join()}`);
const small = ['empty', 'fixed', 'nothing', 'short', 'corrupt'], sized = ['limit', 'larger', 'smaller'], files = ['members', 'padded', 'junk'];
/** Where a cut could matter in a .gz file: in and after the header, before and inside the trailer, at the end of a member and in the padding. */
const corners = (kind) => { const [end] = CASES[kind].ends; return [0, 9, 10, end - 8, end - 1, end, end + 1, CASES[kind].data.length - 1, CASES[kind].data.length]; };

/** name: [worlds, options for `explore`, options for `load`] */
export const FAMILIES = {
  // one event at a time, however the input is cut
  cuts: [[
    ...small.flatMap((kind) => every(kind, 0, [1, 2, 3])), ...sized.flatMap((kind) => every(kind, 0, [1, 2])), ...['stored', 'zlib', 'sum'].flatMap((kind) => every(kind, 0, [1, 2])),
    ...every('empty', 2, [1, 2, 3]), ...every('empty', 2, [1, 2, 3]).map((w) => `${w}/ok`), ...every('fixed', 1, [1, 2]), ...every('fixed', 1, [1, 2]).map((w) => `${w}/ok`),
    ...files.flatMap((kind) => [...every(kind, 0, [2]), ...every(kind, 0, [3], corners(kind))]), 'none/', 'refused/2',
  ], { events: ALL, burst: 1, odd: 1 }],
  pieces: [[...every('empty', 1, [4]), ...every('empty', 1, [4]).map((w) => `${w}/ok`), ...every('fixed', 0, [4])], { events: MAIN, burst: 1, odd: 1 }],
  // every pair of events that meet
  bursts: [[
    ...every('empty', 0, [1, 2, 3]), ...every('empty', 1, [1, 2]), ...every('empty', 1, [1, 2, 3]).map((w) => `${w}/ok`), ...every('fixed', 0, [1, 2]),
    'stored/6', 'none/', 'nothing/', 'nothing/0', 'short/2', 'corrupt/6', 'corrupt/3', 'sum/3', 'limit/3', 'larger/3', 'smaller/4', 'members/21', 'members/22', 'padded/21,23', 'junk/21', 'junk/22', 'refused/',
  ], { events: ALL, odd: 1 }],
  // what onTrailing does, in its first call and in its second
  sinks: [SINKS.flatMap((sink) => [`empty+2/2/${sink}`, `empty+2/1/${sink}`, `empty+3/2,3/${sink}@1`, `empty+2/2,2/${sink}`]), { events: ALL, odd: 1, dots: 1 }],
  odd: [['empty/2', 'fixed/2', 'empty+1/2/ok', 'empty+2/2/late!'], { events: ALL, odd: 2, dots: 1 }],
  triples: [['empty/', 'empty/2', 'empty+1/2', 'empty+1/2/ok', 'empty+1/2/throws', 'corrupt/', 'nothing/'], { events: MAIN, burst: 3, odd: 1, dots: 1 }],
  // the stream waits for a turn of the event loop after every step, or after some
  turns: [['fixed/2', 'fixed/', 'stored/6', 'short/2', 'corrupt/6', 'limit/3', 'members/22', 'fixed+1/5', 'fixed+1/5/ok', 'fixed+1/5/throws', 'fixed+1/4/X'], { events: ALL, odd: 1, dots: 1 }, { turn: 1 / 16 }],
  rarely: [['fixed/0,2', 'stored/6,9', 'members/22', 'fixed+1/5/ok'], { events: ALL, odd: 1, dots: 1 }, { turn: 1 }],
  // steps that are not small, so that one makes output and ends, or fails, as well
  whole: [['fixed/', 'fixed/2', 'fixed+1/', 'fixed+1//ok', 'fixed+1//throws', 'stored/6', 'corrupt/', 'corrupt/3', 'limit/', 'larger/', 'smaller/', 'sum/', 'short/', 'members/', 'members/30', 'junk/'], { events: ALL, odd: 1, dots: 1 }, { make: 64, room: 64 }],
  // two streams and one heap of inflaters
  two: [['empty/ empty/', 'fixed/ empty/1', 'empty+1/2/ok fixed/2', 'corrupt/ empty/', 'empty+1/2/X empty/'], { events: 'wrXA', odd: 1, dots: 1 }],
};
/** Two seconds of it, which notice every bug of tests/planted.js. */
export const QUICK = [
  [['none/', 'refused/', 'nothing/', 'empty/2', 'empty+1/2', 'empty+2/', 'fixed/2', 'fixed+1/1/ok', 'empty+1//throws', 'empty+1//X', 'empty+3//ok', 'empty+3//late', 'empty+2/2,2/throws', 'corrupt/3,3'], { events: 'WCwRrXADBU', burst: 1, odd: 1 }],
  [['members/21'], { events: 'WwrX', burst: 1 }],
  [['limit/', 'fixed+1//ok'], { events: 'WCRrX', burst: 1 }, { make: 64, room: 64 }],
  [['empty+1/2/throws', 'empty+1//late'], { events: 'WrXA', odd: 1, dots: 1 }],
  [['empty/1'], { events: 'WCRX', odd: 1, dots: 1 }],
  [['fixed/2'], { events: 'wrD', dots: 1 }],
  [['fixed/2'], { events: 'wrX', odd: 1, dots: 1 }, { turn: 1 / 16 }],
  [['corrupt/3', 'short/2'], { events: 'wrX', burst: 1, odd: 1 }, { turn: 1 / 16 }],
  [['empty/ empty/'], { events: 'wrX', burst: 1, odd: 1 }],
];

export async function family([names, options, library], edit, wrong) {
  const lib = await load({ ...library, edit }), sum = { worlds: 0, orders: 0, states: 0, longest: 0 };
  for (const name of new Set(names)) {
    const count = await explore(lib, name, { ...options, wrong });
    sum.worlds++; sum.orders += count.orders; sum.states += count.states; sum.longest = Math.max(sum.longest, count.longest);
  }
  return sum;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  Error.stackTraceLimit = 0; // it takes time
  const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise, number = (name, otherwise) => Number(option(name, otherwise));
  const name = option('world'), kinds = new Map();
  const wrong = (order, { message }) => { const kind = `${message.match(/--world='[a-z]+/)} ${order.replace(/\W/g, '')}`; if (!kinds.has(kind) && kinds.size < 40) console.log(message); kinds.set(kind, (kinds.get(kind) ?? 0) + 1); process.exitCode = 1; };
  if (option('play') !== undefined) {
    const lib = await load({ turn: number('turn', Infinity) }), played = await play(lib, name.split(' ').map(world), option('play'));
    console.log(played ? played.lives.map((l) => [l.state, ...l.faults].join('\n')).join('\n') : 'one of these events makes no sense where it stands');
  } else if (option('plant')) { // in a process of its own, as it may hang
    const [, ...changes] = PLANTED[number('plant')];
    let n = 0;
    for (const [f, worlds] of name ? [[name, [[name], { events: option('events', MAIN), burst: number('burst', 2), odd: number('odd', 2) }, { turn: number('turn', Infinity) }]]] : [...QUICK.map((q) => ['quick', q]), ...Object.entries(FAMILIES)]) {
      const edit = (text) => { for (let i = 0; i < changes.length; i += 2) { assert.equal(text.split(changes[i]).length, 2, 'the text to replace is not there'); text = text.replace(changes[i], () => changes[i + 1]); } return text; };
      n += (await family(worlds, edit, (order, { message }) => { console.log(`${f}: ${message.split('\n')[0]}`); process.exit(0); })).orders;
      if (f !== 'quick') console.log(`not in ${n} orders up to ${f}`);
    }
    console.log('NOT NOTICED');
  } else if (process.argv.includes('--planted')) {
    PLANTED.forEach(([what], i) => {
      const { stdout, stderr, signal } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), `--plant=${i}`], { encoding: 'utf8', timeout: number('limit', 60) * 1000 });
      console.log(`${i} ${what}\n    ${stdout.trim()}${signal ? ' stopped after a minute' : stderr.match(/\w*Error.*/)?.[0] ?? ''}`);
    });
  } else if (name) {
    console.log(await family([[name], { events: option('events', MAIN), burst: number('burst', 2), odd: number('odd', 2), revisit: number('revisit', 1) }, { turn: number('turn', Infinity) }], undefined, wrong));
  } else {
    for (const f of option('family', Object.keys(FAMILIES).join()).split(',')) {
      const [names, options, library] = FAMILIES[f];
      console.log(f, JSON.stringify(await family([names, { ...options, revisit: number('revisit', 1) }, library], undefined, wrong)));
    }
    if (kinds.size) console.log(`${kinds.size} kinds of orders go wrong: ${JSON.stringify([...kinds])}`);
  }
}
